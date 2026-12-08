// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * stitch.mjs — assemble finished clips into the final film.
 *
 * Strategy for very long outputs (hours): never build one giant
 * intermediate. Clips are normalised once into uniform segments,
 * concatenated per chapter with stream copy, and chapters are then
 * concatenated the same way. A 10-hour film is therefore ~4500 small
 * encodes + cheap copies, and any chapter can be rebuilt on its own.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { planChapters } from "./planner.mjs";
import { normalizeClip, concatFiles, mixAudio, muxSubtitles, burnSubtitles, resolutionSize, probe } from "./ffmpeg.mjs";
import { progress } from "./manifest.mjs";
import { writeSrt } from "./subtitles.mjs";

export async function stitch(project, { music, narration, musicVolume, force = false, audioFadeSeconds = 0, subtitles = null } = {}) {
  const { dir, config, storyboard } = project;
  const p = progress(storyboard);
  if (p.done !== p.total) {
    throw new Error(`Cannot stitch: ${p.done}/${p.total} clips are done. Finish or retry the remaining clips first.`);
  }
  const [width, height] = resolutionSize(config.resolution, config.aspect);
  const segDir = path.join(dir, "chapters", "_segments");
  await fs.mkdir(segDir, { recursive: true });

  // 1. Normalise every clip to the canonical format (skip existing).
  for (const clip of storyboard.clips) {
    const seg = path.join(segDir, `${clip.id}.mp4`);
    if (!force && (await exists(seg))) continue;
    await normalizeClip(path.join(dir, clip.file), seg, { width, height, fps: config.fps, audioFadeSeconds });
  }

  // 2. Concatenate per chapter (stream copy).
  const chapters = planChapters(storyboard, config.chapterSeconds ?? 600);
  const chapterFiles = [];
  for (let i = 0; i < chapters.length; i++) {
    const out = path.join(dir, "chapters", `chapter_${String(i + 1).padStart(3, "0")}.mp4`);
    const list = chapters[i].map((id) => `file '${path.join(segDir, `${id}.mp4`).replaceAll("'", "'\\''")}'`).join("\n");
    const listFile = path.join(dir, "chapters", `_chapter_${i + 1}.txt`);
    await fs.writeFile(listFile, list + "\n");
    await concatFiles(listFile, out);
    chapterFiles.push(out);
  }

  // 3. Concatenate chapters into the film.
  const filmPath = path.join(dir, "out", `${config.slug ?? "film"}.mp4`);
  if (chapterFiles.length === 1) {
    await fs.copyFile(chapterFiles[0], filmPath);
  } else {
    const listFile = path.join(dir, "chapters", "_film.txt");
    await fs.writeFile(listFile, chapterFiles.map((f) => `file '${f.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
    await concatFiles(listFile, filmPath);
  }

  // 4. Optional music / narration mix.
  let finalPath = filmPath;
  if (music || narration) {
    finalPath = path.join(dir, "out", `${config.slug ?? "film"}_mixed.mp4`);
    await mixAudio(filmPath, finalPath, { music, narration, musicVolume });
  }

  // 5. Optional subtitles, generated from the storyboard's own cues.
  let subtitleFile = null;
  if (subtitles) {
    const srtPath = path.join(dir, "out", `${config.slug ?? "film"}.srt`);
    const cues = await writeSrt(storyboard, srtPath);
    subtitleFile = srtPath;
    if (cues.length) {
      const subtitled = path.join(dir, "out", `${config.slug ?? "film"}${subtitles === "burn" ? "_burned" : "_sub"}.mp4`);
      if (subtitles === "burn") await burnSubtitles(finalPath, srtPath, subtitled);
      else await muxSubtitles(finalPath, srtPath, subtitled);
      finalPath = subtitled;
    }
  }

  const info = await probe(finalPath);
  return { finalPath, chapters: chapterFiles.length, duration: info.duration, width: info.width, height: info.height, subtitleFile };
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
