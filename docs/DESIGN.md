# LoomShot 设计文档

版本：0.1（2026-12-08）
对应代码：`src/`（Node.js ≥ 20，零运行时依赖；外部依赖仅 ffmpeg/ffprobe）

## 1. 问题定义

输入一段总提示词与目标时长（5 分钟 ～ 10 小时以上），输出一条完整长视频。生成在 Gemini 网页端完成，由操作者（真人或带浏览器的主 AI）执行；本工具负责规划、任务分发、校验、状态管理与拼接。

硬约束：Gemini 网页端单次生成只有几秒（Veo 4/6/8 秒；后续模型约 3–15 秒，以运行时 UI 实际档位为准）。因此：

- 片段数 = 总时长 / 单段时长：5 分钟 ≈ 38 段，1 小时 ≈ 450 段，10 小时 ≈ 4500 段。
- 任何环节都不能假设「一次跑完」：额度、网络、浏览器会话都会中断。**可续跑是第一性需求，不是优化项。**

## 2. 架构

| 模块 | 职责 |
|---|---|
| `src/planner.mjs` | 配置 → 分镜表。确定性纯函数，同配置同结果。 |
| `src/prompts.mjs` | 单段提示词组装：固定风格块 + 场景提示词 + 叙事节拍指引 + 连续性指令。 |
| `src/manifest.mjs` | 项目目录与 `storyboard.json` 的原子读写、进度统计。 |
| `src/driver.mjs` | 任务协议：`nextTask` 产出自包含任务；`completeTask` 校验并归档片段、抽尾帧。 |
| `src/ffmpeg.mjs` | 唯一调用 ffmpeg/ffprobe 的地方：探测、抽帧、归一化、拼接、混音。 |
| `src/stitch.mjs` | 分章拼接策略：归一化分段 → 按章 stream copy → 章间合并 → 可选混音。 |
| `src/cli.mjs` | 命令行入口：init / plan / next / submit / fail / status / stitch。 |

## 3. 分镜规划

- 场景（scene）是语义单位：用户可用 `--scenes` 给出多个场景及各自时长（之和必须等于总时长），否则全片为单一场景。
- 片段（clip）是生成单位：场景按 `clipDuration` 切片，时长向上取整到 UI 提供的档位（`clipDurations`，默认 Veo 的 [4, 6, 8]）。模型更换时只改配置，不改代码。
- 每段带 `position`（0–1）并映射到叙事节拍（opening / development / progression / climax / resolution），提示词中注入对应镜头指引，使无分场脚本的长片也有起伏而非无限重复。

## 4. 一致性策略（三层）

1. **固定风格块**：`config.style` 原样出现在每段提示词开头，禁止逐段改写。
2. **参考图（ingredients）**：角色定妆图、场景图先生成并存入 `assets/`，每段任务都要求附上；场景级 `references` 可覆盖全局。
3. **尾帧接首帧**：每段验收时抽出最后一帧存入 `frames/`，下一段任务以它为首帧（frames-to-video），并在提示词中写明「从所附首帧精确开始」。

漂移控制的取舍：长片应以「场景切换」组织而非单一镜头无限延续；同一场景越长，漂移风险越高，分场时建议单场景 ≤ 10 分钟。

## 5. 任务协议（为什么不写死浏览器自动化）

Gemini 网页端没有公开自动化 API，UI 与模型名频繁变化（Veo → Omni 即为一例），且登录、验证码、额度墙都必须由账号持有人处理。因此 driver 不模拟点击，而是定义协议：

```
nextTask() → tasks/clip_XXXX.json + stdout
  { clipId, kind, prompt（原文）, attach{firstFrame, references},
    settings{aspect, durationSeconds}, saveAs, steps[] }
操作者按 steps 在已登录的 Gemini 会话中生成并下载
completeTask(clipId, file) → ffprobe 校验 → clips/ → 抽尾帧 → 状态 done
```

任何能操作浏览器的执行者（人、Muse、Playwright 脚本）都能实现协议的消费端；协议不变，消费端可换。这是把「网页会变」隔离在系统之外的关键决策。

### 5.1 双通道调度（v0.2）

支持两个生成通道同时工作：`gemini-web`（Gemini 网页版，**优先**）与 `antigravity`（Google Antigravity 的 agent）。调度规则由 `driver.nextTask(project, { surface })` 强制执行：

- **租约**：领任务即写入租约（clip.surface + leasedAt），两通道不会领到同一段；任务文件按通道生成各自的操作步骤（网页版是手动生成下载流程，反重力是给其 agent 的指令流程）。
- **优先**：高优先级通道「未阻塞且空闲」时，低优先级通道的请求返回 `deferred`，不发任务；高优先级通道一旦忙碌（持有租约），低优先级通道立即领下一段并行工作。
- **接管**：`blockSurface` 标记某通道阻塞（额度/登录墙），同时释放它持有的全部租约，另一通道全面接管；`unblockSurface` 恢复。
- **过期回收**：租约超过 `leaseMinutes`（默认 30）未提交即自动失效，片段回到 pending，防止崩溃的工人锁死进度。
- **可审计**：每段验收时记录 `producedBy`，成片可追溯每段出自哪个通道。

通道优先级由 `config.surfaces` 数组顺序定义，默认 `["gemini-web", "antigravity"]`；新增通道只需在 `SURFACES` 与 `SURFACE_STEPS` 中登记并列入该数组。

状态机：`pending → in_progress → done`；校验失败或操作者报错 → `failed`，`next` 会重新给出（`attempts` 计数）。额度耗尽时操作者只需停下，状态已落盘，次日继续。

## 6. 音频策略

片段自带音频在拼接点必然不连续（音乐突变、环境声跳变）。默认处理：

- 拼接时保留各段音频并统一为 AAC 48 kHz 立体声（无音轨的片段补静音轨，保证 concat 兼容）；
- 成片级 `--music` 以低音量循环混入、`--narration` 以全音量混入，作为连续性音轨覆盖拼接点；
- 纯氛围片可只用片段原声。逐段交叉淡化列入路线图（需在归一化阶段做 afade，尚未实现）。

## 7. 拼接策略（为 10 小时级设计）

- 每段先归一化（分辨率/帧率/编码/音频参数统一）为独立 segment；
- 每 `chapterSeconds`（默认 600 秒）用 concat demuxer 以 stream copy 合成一章；
- 各章再 stream copy 合并为成片。可选混音是唯一需要重编码音频的步骤（视频仍 copy）。
- 好处：中间产物只有归一化分段是真编码；任何一章可单独重建；成片损坏风险与重做成本都按章隔离。1080p 10 小时成片约 45–90 GB，项目目录应放在大容量磁盘。

## 8. 校验

`completeTask` 的硬校验：文件可被 ffprobe 解析；实际时长与计划时长的差 ≤ 1.5 秒容差。分辨率只记录不拦截（归一化阶段统一处理）。黑帧/冻结帧检测与抽帧接触表在路线图中。

## 9. 已知限制

- 生成速度与额度完全取决于 Gemini 账号档位，本工具不提供也不绕过任何额度。
- 提示词与参考图的实际遵循度取决于当期模型；本工具保证的是流程与状态的正确性。
- `snapDuration` 对非整除时长会向上取档，成片实际时长可能略长于目标（分场总时长校验仍按名义值）。

## 10. 安全与合规

- 工具只在本机文件系统与用户自己的浏览器会话上工作，不保存 Google 凭据。
- 登录、验证码、付费确认永远由账号持有人完成；driver 遇到这些只会上报并暂停。
