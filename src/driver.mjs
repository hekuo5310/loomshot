// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * driver.mjs — the generation driver: how clips get made, and on
 * which surface.
 *
 * Two generation surfaces are supported at the same time:
 *
 *   - `gemini-web`   the Gemini web app (gemini.google.com) — PREFERRED
 *   - `antigravity`  Google Antigravity's agent, working the same task
 *
 * Neither surface has a stable automation API, so the driver does not
 * hard-code clicks. It speaks a small task protocol for whichever
 * agent operates the surface:
 *
 *   1. `nextTask(surface)` leases one clip to that surface and returns
 *      a self-contained task: the exact prompt, the reference images
 *      and first frame to attach, the settings to select, and the file
 *      name the result must be given. The lease is written to
 *      storyboard.json, so two surfaces never receive the same clip.
 *   2. The operating agent performs the generation and drops the clip
 *      into inbox/ (or calls `loomshot submit <clipId> <file>`).
 *   3. `completeTask()` verifies the clip with ffprobe, files it under
 *      clips/, and extracts its last frame as the next clip's first
 *      frame.
 *
 * Priority rule ("web first"): a lower-priority surface is deferred
 * while a higher-priority surface is enabled, unblocked and idle —
 * work flows to the preferred surface first. As soon as the preferred
 * surface is busy (holds a lease), the next surface may take clips in
 * parallel. When a surface hits a quota wall or a sign-in wall, mark
 * it blocked (`blockSurface`): its leases are released and the other
 * surface takes over completely until it is unblocked.
 *
 * Leases expire: a clip leased for longer than `leaseMinutes`
 * (default 30) without being submitted returns to pending, so a
 * crashed worker can never lock a clip forever.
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
import { nextPendingClip, getClip, markClip, saveStoryboard, writeJson } from "./manifest.mjs";

export const SURFACES = [
  { id: "gemini-web", label: "Gemini web app (gemini.google.com)" },
  // Google Flow (Veo 3.1): the surface with true frame-level
  // continuity — Frames to Video takes a start frame, and Scene
  // Builder's Extend continues from a clip's final second, so chained
  // clips join seamlessly. The web app's video tool takes no image
  // input at all (verified 2026-12-08).
  { id: "flow", label: "Google Flow (labs.google, Veo 3.1)" },
  { id: "antigravity", label: "Google Antigravity agent" },
];
export const DEFAULT_SURFACE_ORDER = SURFACES.map((s) => s.id);

/** Enabled surfaces in priority order (config.surfaces overrides). */
export function surfaceOrder(project) {
  const order = project.config.surfaces?.length ? project.config.surfaces : DEFAULT_SURFACE_ORDER;
  return order.filter((id) => SURFACES.some((s) => s.id === id));
}

function surfaceState(project, surface) {
  return project.storyboard.surfaceState?.[surface] ?? {};
}

export function isBlocked(project, surface) {
  return Boolean(surfaceState(project, surface).blocked);
}

function activeLease(project, surface) {
  return project.storyboard.clips.find((c) => c.status === "in_progress" && c.surface === surface) ?? null;
}

/** Return stale leases to pending. Returns how many were released. */
export function expireStaleLeases(project, now = Date.now()) {
  const leaseMs = (project.config.leaseMinutes ?? 30) * 60_000;
  let released = 0;
  for (const clip of project.storyboard.clips) {
    if (clip.status === "in_progress" && clip.leasedAt && now - Date.parse(clip.leasedAt) > leaseMs) {
      clip.status = "pending";
      clip.surface = null;
      clip.leasedAt = null;
      released += 1;
    }
  }
  return released;
}

const SURFACE_STEPS = {
  "gemini-web": (task) => [
    "Open gemini.google.com in the signed-in session and start a new video generation.",
    "Attach the first-frame image and reference images listed in `attach` (skip nulls).",
    "Paste `prompt` verbatim and select the aspect ratio / duration from `settings`.",
    "Generate, wait for completion, and download the resulting video.",
    `Save the download as inbox/${task.saveAs} (or run: loomshot submit ${task.clipId} <downloaded-file>).`,
  ],
  flow: (task) => [
    "Open the film's project in Google Flow (labs.google → Flow), signed in as the account holder.",
    task.attach.firstFrame
      ? "Seamless join: in the Scene Builder, select the previous clip and use Extend with `prompt` — Flow continues from its final second, frame-aligned. (Alternative: Video → Frames, set the attached image as the start frame.)"
      : "Generate the first clip with Video → Text to Video (Veo 3.1), then add it to a Scene in the Scene Builder; later clips join it with Extend.",
    "Paste `prompt` verbatim; model Veo 3.1, aspect from `settings`, clip length closest to `settings.durationSeconds`.",
    // Verified live 2026-12-08: Extend hops are +4s (Omni), scene
    // downloads are CUMULATIVE renders (0..8s, 0..12s, 0..16s), not
    // standalone extension files, and the scene editor refuses to
    // edit scenes over 15s. submitClip's duration tolerance handles
    // the cumulative file; stitching uses the storyboard's clips, so
    // for seamless scenes download the longest cumulative render and
    // treat the scene as one clip.
    "Download the scene render from the latest extension record — Flow downloads are cumulative (each includes everything up to that point), there is no standalone extension file.",
    `Save the download as inbox/${task.saveAs} (or run: loomshot submit ${task.clipId} <downloaded-file>).`,
    "If Flow shows a sign-in, verification, or credit/quota wall, STOP and report it; never work around it.",
  ],
  antigravity: (task) => [
    "In Google Antigravity, start a new agent task in this project directory.",
    "Give the agent `prompt` verbatim as the generation instruction, with the images in `attach` as inputs (first frame first, then reference images).",
    "Ask the agent to produce one video clip of `settings.durationSeconds` seconds at the given aspect ratio using its Gemini generation tools, and to export the resulting MP4.",
    `Have the agent save the clip as inbox/${task.saveAs} in this project directory (afterwards run: loomshot submit ${task.clipId} inbox/${task.saveAs}).`,
    "If Antigravity cannot generate video in the current setup, report that instead of substituting another tool.",
  ],
};

export function buildTask(project, clip, surface = "gemini-web") {
  const { config } = project;
  const task = {
    clipId: clip.id,
    surface,
    kind: clip.index === 0 && clip.references?.length ? "references-to-video" : clip.index === 0 ? "text-to-video" : "frames-to-video",
    prompt: buildClipPrompt(config, clip),
    attach: {
      // Surfaces whose video tool takes no image input (Gemini web app)
      // set framesToVideo=false: don't ask the operator to upload a
      // frame the tool will silently drop.
      firstFrame: clip.firstFrame && config.framesToVideo !== false ? path.join(project.dir, clip.firstFrame) : null,
      references: (clip.references ?? []).map((r) => path.join(project.dir, "assets", r)),
    },
    settings: { aspect: config.aspect, durationSeconds: clip.duration, surface },
    saveAs: `${clip.id}.mp4`,
    steps: [],
  };
  task.steps = (SURFACE_STEPS[surface] ?? SURFACE_STEPS["gemini-web"])(task);
  return task;
}

/**
 * Lease the next clip to `surface`.
 * Returns the task, or { deferred: true, ... } when a higher-priority
 * surface should take work first, or null when nothing remains.
 */
export async function nextTask(project, { surface = "gemini-web" } = {}) {
  const order = surfaceOrder(project);
  if (!order.includes(surface)) {
    throw new Error(`Surface "${surface}" is not enabled for this project (enabled: ${order.join(", ")})`);
  }
  if (isBlocked(project, surface)) {
    return { deferred: true, surface, reason: `Surface ${surface} is marked blocked: ${surfaceState(project, surface).reason ?? "unspecified"}` };
  }

  const released = expireStaleLeases(project);
  if (released) await saveStoryboard(project.dir, project.storyboard);

  // Priority: defer to any higher-priority surface that is unblocked
  // and idle. A busy higher surface means parallel work is allowed.
  for (const higher of order.slice(0, order.indexOf(surface))) {
    if (!isBlocked(project, higher) && !activeLease(project, higher)) {
      return {
        deferred: true,
        surface,
        waitingFor: higher,
        reason: `Priority: ${higher} is preferred and idle; give it the next task first. ${surface} receives tasks while ${higher} is busy or blocked.`,
      };
    }
  }

  const clip = nextPendingClip(project.storyboard);
  if (!clip) return null;
  await markClip(project.dir, project.storyboard, clip.id, {
    status: "in_progress",
    surface,
    leasedAt: new Date().toISOString(),
    attempts: clip.attempts + 1,
  });
  const task = buildTask(project, clip, surface);
  await writeJson(path.join(project.dir, "tasks", `${clip.id}.json`), task);
  return task;
}

/** Mark a surface blocked (quota / sign-in wall) and release its leases. */
export async function blockSurface(project, surface, reason = "unspecified") {
  project.storyboard.surfaceState ??= {};
  project.storyboard.surfaceState[surface] = { blocked: true, reason: String(reason), at: new Date().toISOString() };
  for (const clip of project.storyboard.clips) {
    if (clip.status === "in_progress" && clip.surface === surface) {
      clip.status = "pending";
      clip.surface = null;
      clip.leasedAt = null;
    }
  }
  await saveStoryboard(project.dir, project.storyboard);
}

export async function unblockSurface(project, surface) {
  project.storyboard.surfaceState ??= {};
  delete project.storyboard.surfaceState[surface];
  await saveStoryboard(project.dir, project.storyboard);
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
  if (Math.abs(info.duration - clip.duration) > durationTolerance) {
    await markClip(project.dir, project.storyboard, clipId, {
      status: "failed",
      surface: null,
      leasedAt: null,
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
    producedBy: clip.surface ?? null,
    surface: null,
    leasedAt: null,
    error: null,
  });
  return { clip, info };
}

export async function failTask(project, clipId, reason) {
  return markClip(project.dir, project.storyboard, clipId, {
    status: "failed",
    surface: null,
    leasedAt: null,
    error: String(reason),
  });
}
