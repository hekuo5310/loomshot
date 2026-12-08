// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * manifest.mjs — project state on disk.
 *
 * A project directory looks like:
 *   loomshot.json    config (input)
 *   storyboard.json  plan + per-clip status (the manifest)
 *   assets/          reference images generated first, reused everywhere
 *   clips/           clip_0001.mp4 ... (accepted generations)
 *   frames/          clip_0001_last.png ... (handoff frames)
 *   chapters/        chapter_001.mp4 ...
 *   out/             final film
 *   inbox/           drop zone for fresh downloads from the browser
 *
 * The storyboard is the single source of truth. Every write is atomic
 * (tmp file + rename) so a crash, a dead battery or a quota pause can
 * never corrupt progress: rerunning simply resumes at the first clip
 * whose status is not "done".
 */

import { promises as fs } from "node:fs";
import path from "node:path";

export const PROJECT_DIRS = ["assets", "clips", "frames", "chapters", "out", "inbox", "tasks"];

export async function initProject(dir, config) {
  await fs.mkdir(dir, { recursive: true });
  for (const d of PROJECT_DIRS) await fs.mkdir(path.join(dir, d), { recursive: true });
  await writeJson(path.join(dir, "loomshot.json"), config);
  return dir;
}

export async function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  await fs.rename(tmp, file);
}

export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

export async function loadProject(dir) {
  const config = await readJson(path.join(dir, "loomshot.json"));
  let storyboard = null;
  try {
    storyboard = await readJson(path.join(dir, "storyboard.json"));
  } catch {
    /* not planned yet */
  }
  return { dir, config, storyboard };
}

export async function saveStoryboard(dir, storyboard) {
  storyboard.updatedAt = new Date().toISOString();
  await writeJson(path.join(dir, "storyboard.json"), storyboard);
}

export function nextPendingClip(storyboard) {
  return storyboard.clips.find((c) => c.status === "pending" || c.status === "failed") ?? null;
}

export function progress(storyboard) {
  const counts = { total: storyboard.clips.length, done: 0, pending: 0, failed: 0, in_progress: 0 };
  let doneSeconds = 0;
  for (const clip of storyboard.clips) {
    counts[clip.status] = (counts[clip.status] ?? 0) + 1;
    if (clip.status === "done") doneSeconds += clip.duration;
  }
  return { ...counts, doneSeconds, totalSeconds: storyboard.totalDuration };
}

export function getClip(storyboard, clipId) {
  const clip = storyboard.clips.find((c) => c.id === clipId);
  if (!clip) throw new Error(`Unknown clip: ${clipId}`);
  return clip;
}

export async function markClip(dir, storyboard, clipId, patch) {
  const clip = getClip(storyboard, clipId);
  Object.assign(clip, patch);
  await saveStoryboard(dir, storyboard);
  return clip;
}
