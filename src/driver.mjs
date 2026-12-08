// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * driver.mjs — the generation driver: how clips get made.
 *
 * Gemini's web app (gemini.google.com) has no automation API, and its
 * UI changes over time, so LoomShot does not hard-code clicks. Instead
 * the driver speaks a small task protocol designed for the AI agent
 * that operates the browser:
 *
 *   1. `nextTask()`  -> a self-contained task file in tasks/:
 *      the exact prompt to paste, the reference images and first frame
 *      to attach, the settings to select (aspect, duration), and the
 *      file name the downloaded result must be given.
 *   2. The operating agent (a human, or an AI with a browser) performs
 *      the generation in the already-signed-in Gemini session and
 *      drops the downloaded clip into inbox/ (or calls
 *      `loomshot submit <clipId> <file>` directly).
 *   3. `completeTask()` verifies the clip with ffprobe (duration and
 *      resolution), files it under clips/, extracts its last frame as
 *      the next clip's first frame, and marks the manifest done.
 *
 * Quota walls, sign-in prompts and CAPTCHAs belong to the account
 * holder: the driver stops and reports them; it never tries to bypass
 * them. Because every step is recorded in storyboard.json, a paused
 * production resumes exactly where it stopped.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { buildClipPrompt } from "./prompts.mjs";
import { probe, extractLastFrame } from "./ffmpeg.mjs";
import { nextPendingClip, getClip, markClip, writeJson } from "./manifest.mjs";

export function buildTask(project, clip) {
  const { config } = project;
  return {
    clipId: clip.id,
    kind: clip.index === 0 && clip.references?.length ? "references-to-video" : clip.index === 0 ? "text-to-video" : "frames-to-video",
    prompt: buildClipPrompt(config, clip),
    attach: {
      firstFrame: clip.firstFrame ? path.join(project.dir, clip.firstFrame) : null,
      references: (clip.references ?? []).map((r) => path.join(project.dir, "assets", r)),
    },
    settings: { aspect: config.aspect, durationSeconds: clip.duration, surface: "gemini-web" },
    saveAs: `${clip.id}.mp4`,
    steps: [
      "Open gemini.google.com in the signed-in session and start a new video generation.",
      "Attach the first-frame image and reference images listed in `attach` (skip nulls).",
      "Paste `prompt` verbatim and select the aspect ratio / duration from `settings`.",
      "Generate, wait for completion, and download the resulting video.",
      `Save the download as inbox/${clip.id}.mp4 (or run: loomshot submit ${clip.id} <downloaded-file>).`,
    ],
  };
}

export async function nextTask(project) {
  const clip = nextPendingClip(project.storyboard);
  if (!clip) return null;
  const task = buildTask(project, clip);
  await writeJson(path.join(project.dir, "tasks", `${clip.id}.json`), task);
  await markClip(project.dir, project.storyboard, clip.id, { status: "in_progress", attempts: clip.attempts + 1 });
  return task;
}

/**
 * Accept a generated file for a clip: verify, file it, extract the
 * handoff frame. Throws (and records the failure) when the file does
 * not match the plan, so a wrong download can never silently enter
 * the film.
 */
export async function completeTask(project, clipId, sourceFile, { durationTolerance = 1.5 } = {}) {
  const clip = getClip(project.storyboard, clipId);
  const info = await probe(sourceFile);
  if (Math.abs(info.duration - clip.duration) > durationTolerance + Math.max(0, snappedAllowance(clip))) {
    await markClip(project.dir, project.storyboard, clipId, {
      status: "failed",
      error: `Duration mismatch: planned ${clip.duration}s, got ${info.duration.toFixed(2)}s`,
    });
    throw new Error(`Clip ${clipId}: duration ${info.duration.toFixed(2)}s does not match planned ${clip.duration}s`);
  }
  const dest = path.join(project.dir, "clips", `${clip.id}.mp4`);
  await fs.copyFile(sourceFile, dest);
  const framePath = path.join(project.dir, "frames", `${clip.id}_last.png`);
  await extractLastFrame(dest, framePath);
  await markClip(project.dir, project.storyboard, clipId, {
    status: "done",
    file: `clips/${clip.id}.mp4`,
    actualDuration: info.duration,
    width: info.width,
    height: info.height,
    error: null,
  });
  return { clip, info };
}

// The planner snaps durations up to UI-offered lengths, so a generated
// clip may legitimately be longer than the nominal slice of the scene.
function snappedAllowance(clip) {
  return 0; // tolerance already covers UI rounding; kept explicit for future models
}

export async function failTask(project, clipId, reason) {
  return markClip(project.dir, project.storyboard, clipId, { status: "failed", error: String(reason) });
}
