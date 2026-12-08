// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * planner.mjs — turn (prompt, target duration) into a storyboard.
 *
 * Gemini's web app generates only a few seconds per request, so a long
 * film is planned as a chain of clips. The planner is deterministic:
 * the same config always yields the same storyboard, which is what
 * makes resumable, auditable production possible.
 *
 * Scene input: config.scenes is an optional list of
 * { title, prompt, duration } (seconds). When omitted, the whole film
 * is a single scene built from config.prompt. Every scene is cut into
 * clips of config.clipDuration seconds (the last clip of a scene takes
 * the remainder). Clip durations are snapped to the lengths the web UI
 * actually offers (config.clipDurations, default [4, 6, 8] for Veo;
 * set [3..15] style ranges via clipDuration + allowRemainder).
 */

export function snapDuration(seconds, allowed = [4, 6, 8]) {
  // Smallest offered length that covers `seconds` (min: smallest offered).
  const sorted = [...allowed].sort((a, b) => a - b);
  for (const d of sorted) if (seconds <= d) return d;
  return sorted[sorted.length - 1];
}

export function planStoryboard(config) {
  const scenes = config.scenes?.length
    ? config.scenes
    : [{ title: "main", prompt: config.prompt, duration: config.duration }];

  const total = scenes.reduce((s, sc) => s + sc.duration, 0);
  if (Math.abs(total - config.duration) > 1 && config.scenes?.length) {
    throw new Error(`Scene durations sum to ${total}s but target duration is ${config.duration}s`);
  }

  const clips = [];
  let cursor = 0;
  scenes.forEach((scene, sceneIndex) => {
    let remaining = scene.duration;
    let sceneClipIndex = 0;
    while (remaining > 0) {
      const want = Math.min(config.clipDuration, remaining);
      const duration = config.snapDurations === false ? want : snapDuration(want, config.clipDurations);
      const index = clips.length;
      clips.push({
        id: `clip_${String(index + 1).padStart(4, "0")}`,
        index,
        scene: sceneIndex,
        sceneTitle: scene.title,
        start: cursor,
        duration,
        prompt: scene.prompt,
        position: total ? cursor / total : 0,
        status: "pending", // pending -> in_progress -> done | failed
        attempts: 0,
        surface: null, // which surface holds the lease while in_progress
        leasedAt: null, // ISO time of the current lease (stale leases expire)
        producedBy: null, // surface that actually produced the accepted clip
        file: null,
        firstFrame: index === 0 ? null : `frames/${clips[index - 1]?.id ?? ""}_last.png`,
        references: scene.references ?? config.references ?? [],
        // Subtitles: scene.subtitles[i] is the cue for the i-th clip of
        // the scene; scene.subtitle is one cue spanning the whole scene,
        // carried on its first clip with subtitleDuration = scene length.
        subtitle: scene.subtitles?.[sceneClipIndex] ?? (sceneClipIndex === 0 ? scene.subtitle ?? null : null),
        subtitleDuration: scene.subtitles?.[sceneClipIndex] ? duration : sceneClipIndex === 0 && scene.subtitle ? scene.duration : duration,
        error: null,
      });
      cursor += duration;
      remaining -= duration;
      sceneClipIndex += 1;
    }
  });

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    config: {
      title: config.title,
      duration: config.duration,
      clipDuration: config.clipDuration,
      aspect: config.aspect,
      resolution: config.resolution,
      fps: config.fps,
    },
    totalDuration: cursor,
    surfaceState: {}, // surfaceId -> { blocked, reason, at }
    clips,
  };
}

/** Group clip ids into chapters of at most `chapterSeconds`. */
export function planChapters(storyboard, chapterSeconds = 600) {
  const chapters = [];
  let current = [];
  let length = 0;
  for (const clip of storyboard.clips) {
    if (length > 0 && length + clip.duration > chapterSeconds) {
      chapters.push(current);
      current = [];
      length = 0;
    }
    current.push(clip.id);
    length += clip.duration;
  }
  if (current.length) chapters.push(current);
  return chapters;
}
