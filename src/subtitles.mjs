// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * subtitles.mjs — build an SRT track from the storyboard.
 *
 * Cues come from the plan itself (scene.subtitle / scene.subtitles),
 * so timings are exact by construction: a cue starts at its clip's
 * planned start and lasts its subtitleDuration. No transcription or
 * alignment step is needed, and regenerating is deterministic.
 */

import { promises as fs } from "node:fs";

export function cuesFromStoryboard(storyboard) {
  const cues = [];
  for (const clip of storyboard.clips) {
    if (!clip.subtitle) continue;
    cues.push({
      clipId: clip.id,
      start: clip.start,
      end: clip.start + (clip.subtitleDuration ?? clip.duration),
      text: String(clip.subtitle),
    });
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function formatSrtTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const milli = ms % 1000;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(milli, 3)}`;
}

export function toSrt(cues) {
  return cues
    .map((cue, i) => `${i + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.text}\n`)
    .join("\n");
}

export async function writeSrt(storyboard, outFile) {
  const cues = cuesFromStoryboard(storyboard);
  await fs.writeFile(outFile, toSrt(cues), "utf8");
  return cues;
}
