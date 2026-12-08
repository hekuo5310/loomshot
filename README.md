# LoomShot

**Weave Gemini-generated shots into long-form video.** 输入一段提示词，输出 5 分钟到 10 小时以上的长视频：LoomShot 把目标时长拆成分镜，由操作者（真人或带浏览器的 AI agent）在 Gemini 网页端逐段生成图片/视频，再自动校验、按章拼接成片。全程可中断、可续跑。

[![License: MPL-2.0](https://img.shields.io/badge/License-MPL--2.0-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D20-green)

## 为什么需要它

Gemini 网页端单次只能生成几秒钟的视频（Veo 为 4/6/8 秒，现行模型约 3–10 秒）。做长片唯一的办法是生成成百上千个短片段再拼起来——难点不在拼接，而在：

- **规划**：4500 个片段（10 小时）不能靠手记；
- **一致性**：角色、场景、风格不能越拼越漂；
- **续跑**：额度耗尽、关机、生成失败都不能推倒重来；
- **质检**：下错文件、时长不对的片段不能混进成片。

LoomShot 就是为这四件事写的：零依赖的 Node.js CLI + ffmpeg。

## 工作原理

```
总提示词 + 目标时长
      │
      ▼
 分镜规划 planner ──► storyboard.json（每段：提示词/时长/状态）
      │
      ▼
 参考图先行（角色定妆图、场景图存入 assets/，全程复用）
      │
      ▼
 逐段生成 driver ──► `loomshot next` 给出一段的完整任务：
      │                提示词原文 + 要附的首帧/参考图 + 网页设置
      │                操作者在 Gemini 网页端生成、下载
      ▼
 提交校验 submit ──► ffprobe 核对时长/分辨率 → 存入 clips/
      │                并抽出尾帧，作为下一段的首帧（首尾相接）
      ▼
 按章拼接 stitch ──► 统一编码 → 每 10 分钟一章无损合并
                     → 各章合并成片 → 可选混入音乐/旁白音轨
```

## 快速开始

需要 Node.js ≥ 20 和 ffmpeg ≥ 5 在 PATH 中。

```bash
# 1. 建项目：5 分钟，单一提示词
node src/cli.mjs init ./projects/lighthouse \
  --title "灯塔的一天" \
  --prompt "A lighthouse on a rocky coast, waves, changing light" \
  --style "cinematic, warm colour grade, anamorphic" \
  --duration 5m --clip 8 --aspect 16:9

# 2. 看下一段的生成任务（默认网页版；操作者照着在 Gemini 网页端生成）
node src/cli.mjs next ./projects/lighthouse
#    反重力（Antigravity）可同时领任务并行生成：
node src/cli.mjs next ./projects/lighthouse --surface antigravity

# 3. 把下载好的片段提交（自动校验 + 抽尾帧）
node src/cli.mjs submit ./projects/lighthouse clip_0001 ~/Downloads/gemini-clip.mp4

# 4. 随时看进度；全部完成后拼接
node src/cli.mjs status ./projects/lighthouse
node src/cli.mjs stitch ./projects/lighthouse --music ./bgm.mp3
```

多场景长片用 `--scenes scenes.json` 代替 `--prompt`，格式见 [examples/scenes.example.json](examples/scenes.example.json)，各场景时长之和必须等于总时长。

## 双通道：网页版 + 反重力（Antigravity）

两个生成通道可以**同时使用，网页版优先**：

- **租约调度**：`next` 把片段租给一个通道，租约写进 `storyboard.json`，两个通道永远不会领到同一段；
- **优先规则**：网页版空闲时，反重力的 `next` 会被暂缓（deferred），任务先给网页版；网页版忙着（已持有租约）时，反重力立即领下一段并行生成；
- **接管**：网页版撞到额度墙/登录墙时 `loomshot block <项目> gemini-web "原因"`，它的租约自动释放，反重力全面接管；恢复后 `unblock` 即可；
- **租约过期**：通道崩溃或关机超过 30 分钟（`--lease-minutes` 可调）未提交，片段自动回到待办，不会锁死；
- `status` 会分别报告每个通道的在租片段与已产出片段数，成片里每段都记录了实际由哪个通道生成（`producedBy`）。

## 规模参考（按 8 秒/段）

| 目标时长 | 片段数 | 建议 |
|---|---|---|
| 5 分钟 | 38 | 单次会话可完成 |
| 30 分钟 | 225 | 全自动队列跑批 |
| 1 小时 | 450 | 注意账号每日生成额度 |
| 10 小时 | 4500 | 分章生产、跨多日续跑，逐章交付 |

瓶颈是 Gemini 账号的生成额度与耗时，不是拼接。设计细节见 [docs/DESIGN.md](docs/DESIGN.md)。

## 设计原则

- **确定性**：同一配置永远生成同一份分镜表，可审计、可复现。
- **单一事实来源**：`storyboard.json` 记录每段状态，原子写入，中断不丢进度。
- **不写死网页 UI**：Gemini 网页没有自动化 API 且界面常变，driver 用「任务协议」与操作者协作（见 docs/DESIGN.md），登录与验证码永远由账号持有人完成，工具不绕过任何验证。
- **坏段只重做一段**：校验不过的片段标记 failed，`next` 会重新给出，绝不整片重来。

## 测试

```bash
npm test   # 单元测试 + 端到端集成测试（本地模拟生成 -> 拼接 -> 校验成片）
```

## 全部功能（v0.3）

```bash
# 质检：黑帧检测 + 每段抽帧接触表（qc/contact_*.png），--fail-flagged 把坏段打回重生
node src/cli.mjs qc ./projects/lighthouse --fail-flagged

# 字幕：scenes 里给场景写 subtitle（整场一条）或 subtitles（逐段），拼接时自动生成 SRT
node src/cli.mjs stitch ./projects/lighthouse --subtitles        # 软字幕（mov_text 轨）
node src/cli.mjs stitch ./projects/lighthouse --burn-subtitles   # 硬字幕（烧录进画面）
node src/cli.mjs subtitles ./projects/lighthouse                 # 只导出 SRT

# 拼接处音频淡化（淡出+淡入，听感等同交叉淡化，消除拼接爆音）
node src/cli.mjs stitch ./projects/lighthouse --audio-fade 0.3

# 多账号额度排期：按各账号每日额度（网页版优先）排出逐日生成表与完成日期
node src/cli.mjs schedule ./projects/lighthouse --daily-web 100 --daily-antigravity 50

# 可选全自动：Playwright 驱动已登录的浏览器配置逐段生成（需自行安装 playwright；
# 遇登录/验证码/额度墙立即停下并标记阻塞，绝不绕过）
npm i -D playwright && npx playwright install chromium
node src/cli.mjs auto ./projects/lighthouse --profile ~/.loomshot-profile --max 20
```

## 路线图

- [x] v0.1 分镜规划、任务协议驱动、校验提交、分章拼接、音乐/旁白混音
- [x] v0.2 双通道调度：Gemini 网页版（优先）+ Antigravity 并行租约、阻塞接管、租约过期回收
- [x] v0.3 QC 接触表与黑帧检测、字幕轨（SRT 生成/封装/烧录）、拼接音频淡化、多账号额度排期、可选 Playwright 自动驱动

## 许可证

[Mozilla Public License 2.0](LICENSE)
