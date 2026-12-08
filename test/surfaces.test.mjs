// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { initProject, loadProject, saveStoryboard } from "../src/manifest.mjs";
import { planStoryboard } from "../src/planner.mjs";
import { nextTask, blockSurface, unblockSurface } from "../src/driver.mjs";

async function makeProject() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loomshot-surfaces-"));
  const config = {
    title: "surfaces", slug: "surfaces", prompt: "a lighthouse",
    duration: 24, clipDuration: 8, clipDurations: [8], snapDurations: true,
    aspect: "16:9", resolution: "720p", fps: 24, chapterSeconds: 600,
    style: "", negativePrompt: "", references: [],
    surfaces: ["gemini-web", "antigravity"], leaseMinutes: 30,
  };
  await initProject(dir, config);
  await saveStoryboard(dir, planStoryboard(config));
  return loadProject(dir);
}

test("web is preferred: Antigravity is deferred while the web surface is idle", async () => {
  const project = await makeProject();
  const result = await nextTask(project, { surface: "antigravity" });
  assert.equal(result.deferred, true);
  assert.equal(result.waitingFor, "gemini-web");
  // Nothing was leased.
  assert.ok(project.storyboard.clips.every((c) => c.status === "pending"));
});

test("both surfaces work in parallel on different clips", async () => {
  const project = await makeProject();
  const webTask = await nextTask(project, { surface: "gemini-web" });
  assert.equal(webTask.clipId, "clip_0001");
  assert.equal(webTask.surface, "gemini-web");

  const agTask = await nextTask(project, { surface: "antigravity" });
  assert.equal(agTask.deferred, undefined);
  assert.equal(agTask.clipId, "clip_0002");
  assert.match(agTask.steps.join(" "), /Antigravity/);

  const leases = project.storyboard.clips.filter((c) => c.status === "in_progress");
  assert.deepEqual(leases.map((c) => c.surface).sort(), ["antigravity", "gemini-web"]);
});

test("blocking the web surface hands everything to Antigravity and releases web leases", async () => {
  const project = await makeProject();
  await nextTask(project, { surface: "gemini-web" }); // leases clip_0001 to web
  await blockSurface(project, "gemini-web", "daily quota exhausted");

  const fresh = await loadProject(project.dir);
  assert.equal(fresh.storyboard.clips[0].status, "pending"); // lease released

  const agTask = await nextTask(fresh, { surface: "antigravity" });
  assert.equal(agTask.clipId, "clip_0001");

  const webResult = await nextTask(fresh, { surface: "gemini-web" });
  assert.equal(webResult.deferred, true);
  assert.match(webResult.reason, /blocked/);

  await unblockSurface(fresh, "gemini-web");
  const webTask = await nextTask(fresh, { surface: "gemini-web" });
  assert.equal(webTask.clipId, "clip_0002");
});

test("a stale lease expires and the clip is offered again", async () => {
  const project = await makeProject();
  const first = await nextTask(project, { surface: "gemini-web" });
  // Simulate a crashed worker: backdate the lease beyond leaseMinutes.
  project.storyboard.clips[0].leasedAt = new Date(Date.now() - 31 * 60_000).toISOString();
  await saveStoryboard(project.dir, project.storyboard);

  const fresh = await loadProject(project.dir);
  const second = await nextTask(fresh, { surface: "gemini-web" });
  assert.equal(second.clipId, first.clipId);
  assert.equal(fresh.storyboard.clips[0].attempts, 2);
});

test("flow surface: seamless Extend steps, ordered between web and Antigravity", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loomshot-flow-"));
  const config = {
    title: "flow", slug: "flow", prompt: "a lighthouse",
    duration: 24, clipDuration: 8, clipDurations: [8], snapDurations: true,
    aspect: "16:9", resolution: "720p", fps: 24, chapterSeconds: 600,
    style: "", negativePrompt: "", references: [],
    surfaces: ["gemini-web", "flow", "antigravity"], leaseMinutes: 30,
  };
  await initProject(dir, config);
  await saveStoryboard(dir, planStoryboard(config));
  const project = await loadProject(dir);

  // Web idle -> flow defers to web, like Antigravity does.
  const deferred = await nextTask(project, { surface: "flow" });
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.waitingFor, "gemini-web");

  // Web busy -> flow takes the next clip with Extend instructions.
  await nextTask(project, { surface: "gemini-web" });
  const flowTask = await nextTask(project, { surface: "flow" });
  assert.equal(flowTask.clipId, "clip_0002");
  assert.match(flowTask.steps.join(" "), /Extend/);
  assert.match(flowTask.steps.join(" "), /Flow/);
});

test("an unknown surface is rejected", async () => {
  const project = await makeProject();
  await assert.rejects(() => nextTask(project, { surface: "runway" }), /not enabled/);
});
