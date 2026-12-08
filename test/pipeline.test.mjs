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
import { initProject, loadProject, saveStoryboard, progress } from "../src/manifest.mjs";
import { planStoryboard } from "../src/planner.mjs";
import { nextTask, completeTask } from "../src/driver.mjs";
import { stitch } from "../src/stitch.mjs";
import { probe } from "../src/ffmpeg.mjs";

const run = promisify(execFile);
const hasFfmpeg = await run("ffmpeg", ["-version"]).then(() => true).catch(() => false);

async function makeClip(file, seconds, color) {
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
}

test("end to end: plan -> generate (simulated) -> submit -> stitch", { skip: !hasFfmpeg }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loomshot-"));
  const config = {
    title: "integration", slug: "integration", prompt: "two colours",
    duration: 12, clipDuration: 6, clipDurations: [6], snapDurations: true,
    aspect: "16:9", resolution: "720p", fps: 24, chapterSeconds: 12,
    style: "flat test footage", negativePrompt: "", references: [],
  };
  await initProject(dir, config);
  const storyboard = planStoryboard(config);
  await saveStoryboard(dir, storyboard);
  assert.equal(storyboard.clips.length, 2);

  // Simulate the operating agent: ask for tasks, "generate" locally, submit.
  for (const color of ["red", "blue"]) {
    const project = await loadProject(dir);
    const task = await nextTask(project);
    assert.ok(task, "expected a pending task");
    assert.match(task.prompt, /flat test footage/);
    const raw = path.join(dir, "inbox", task.saveAs);
    await makeClip(raw, task.settings.durationSeconds, color);
    await completeTask(project, task.clipId, raw);
  }

  const project = await loadProject(dir);
  assert.deepEqual(progress(project.storyboard), {
    total: 2, done: 2, pending: 0, failed: 0, in_progress: 0, doneSeconds: 12, totalSeconds: 12,
  });

  const result = await stitch(project);
  assert.equal(result.chapters, 1);
  const info = await probe(result.finalPath);
  assert.ok(Math.abs(info.duration - 12) < 0.6, `final duration ${info.duration}`);
  assert.equal(info.width, 1280);
  assert.equal(info.height, 720);
});

test("completeTask rejects a clip with the wrong duration", { skip: !hasFfmpeg }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loomshot-"));
  const config = {
    title: "t", slug: "t", prompt: "x", duration: 8, clipDuration: 8,
    clipDurations: [8], snapDurations: true, aspect: "16:9",
    resolution: "720p", fps: 24, chapterSeconds: 600, style: "", negativePrompt: "", references: [],
  };
  await initProject(dir, config);
  await saveStoryboard(dir, planStoryboard(config));
  const project = await loadProject(dir);
  const task = await nextTask(project);
  const raw = path.join(dir, "inbox", task.saveAs);
  await makeClip(raw, 3, "green");
  await assert.rejects(() => completeTask(project, task.clipId, raw), /does not match/);
  const after = await loadProject(dir);
  assert.equal(after.storyboard.clips[0].status, "failed");
});
