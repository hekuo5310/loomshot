// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { initProject, loadProject, saveStoryboard } from "../src/manifest.mjs";
import { planStoryboard } from "../src/planner.mjs";
import { nextTask, completeTask } from "../src/driver.mjs";
import { cuesFromStoryboard, toSrt, formatSrtTime } from "../src/subtitles.mjs";
import { runQc, parseBlackSegments } from "../src/qc.mjs";
import { buildSchedule } from "../src/quota.mjs";
import { runAuto, BlockedError, loadPlaywright } from "../src/drivers/playwright.mjs";

const run = promisify(execFile);
const hasFfmpeg = await run("ffmpeg", ["-version"]).then(() => true).catch(() => false);

async function makeClip(file, seconds, color) {
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
}

function baseConfig(extra = {}) {
  return {
    title: "features", slug: "features", prompt: "x",
    duration: 16, clipDuration: 8, clipDurations: [8], snapDurations: true,
    aspect: "16:9", resolution: "720p", fps: 24, chapterSeconds: 600,
    style: "", negativePrompt: "", references: [],
    surfaces: ["gemini-web", "antigravity"], leaseMinutes: 30, accounts: [],
    ...extra,
  };
}

async function makeProject(config) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loomshot-features-"));
  await initProject(dir, config);
  await saveStoryboard(dir, planStoryboard(config));
  return loadProject(dir);
}

async function generateAll(project, colors) {
  for (const color of colors) {
    const p = await loadProject(project.dir);
    const task = await nextTask(p, { surface: "gemini-web" });
    const raw = path.join(project.dir, "inbox", task.saveAs);
    await makeClip(raw, task.settings.durationSeconds, color);
    await completeTask(p, task.clipId, raw);
  }
  return loadProject(project.dir);
}

test("subtitles: scene-spanning cue and per-clip cues land on the right timings", () => {
  const sb = planStoryboard(baseConfig({
    duration: 24,
    scenes: [
      { title: "a", prompt: "x", duration: 16, subtitle: "Scene A narration" },
      { title: "b", prompt: "y", duration: 8, subtitles: ["Only clip of B"] },
    ],
  }));
  const cues = cuesFromStoryboard(sb);
  assert.equal(cues.length, 2);
  assert.deepEqual([cues[0].start, cues[0].end], [0, 16]);
  assert.deepEqual([cues[1].start, cues[1].end], [16, 24]);
  const srt = toSrt(cues);
  assert.match(srt, /00:00:00,000 --> 00:00:16,000/);
  assert.equal(formatSrtTime(3661.5), "01:01:01,500");
});

test("quota schedule fills the preferred surface first and computes the finish date", async () => {
  const project = await makeProject(baseConfig({ duration: 2000 })); // 250 clips
  const schedule = buildSchedule(project, [
    { id: "ag", surface: "antigravity", dailyClips: 50 },
    { id: "web", surface: "gemini-web", dailyClips: 100 },
  ], { startDate: new Date("2026-12-08T00:00:00") });
  assert.equal(schedule.totalDays, 2);
  assert.equal(schedule.finishDate, "2026-12-09");
  assert.deepEqual(schedule.days[0].assignments.map((a) => [a.account, a.clips]), [["web", 100], ["ag", 50]]);
  assert.equal(schedule.days[1].total, 100);
});

test("qc flags a fully black clip and writes a contact sheet", { skip: !hasFfmpeg }, async () => {
  const project = await generateAll(await makeProject(baseConfig()), ["red", "black"]);
  const report = await runQc(project);
  assert.equal(report.clipsChecked, 2);
  assert.deepEqual(report.flagged.map((f) => f.clipId), ["clip_0002"]);
  assert.equal(report.sheets.length, 1);
  await fs.access(path.join(project.dir, "qc", "contact_001.png"));
  await fs.access(path.join(project.dir, "qc", "report.json"));
});

test("blackdetect output parsing", () => {
  const segs = parseBlackSegments("[blackdetect @ 0x1] black_start:1.5 black_end:4 black_duration:2.5\n");
  assert.deepEqual(segs, [{ start: 1.5, end: 4, duration: 2.5 }]);
});

test("runAuto completes clips with an injected driver and stops on BlockedError", { skip: !hasFfmpeg }, async () => {
  const project = await makeProject(baseConfig());
  const fakeDriver = {
    async generate(task, inboxDir) {
      const file = path.join(inboxDir, task.saveAs);
      await makeClip(file, task.settings.durationSeconds, "blue");
      return file;
    },
  };
  const result = await runAuto(project, { surface: "gemini-web", driver: fakeDriver });
  assert.equal(result.completed, 2);
  assert.equal(result.stopped, "all-done");

  const project2 = await makeProject(baseConfig());
  const blockedDriver = { async generate() { throw new BlockedError("quota wall (simulated)"); } };
  const result2 = await runAuto(project2, { surface: "gemini-web", driver: blockedDriver });
  assert.equal(result2.stopped, "blocked");
  const fresh = await loadProject(project2.dir);
  assert.equal(fresh.storyboard.surfaceState["gemini-web"].blocked, true);
});

test("loadPlaywright gives an install hint when the optional dependency is absent", async () => {
  const installed = await import("playwright").then(() => true).catch(() => false);
  if (installed) return; // environment has it; nothing to assert
  await assert.rejects(() => loadPlaywright(), /npm i -D playwright/);
});
