// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * ffmpeg.mjs — the only place that shells out to ffmpeg/ffprobe.
 * Requires ffmpeg >= 5 on PATH. All functions throw with the tail of
 * ffmpeg's stderr attached, so failures are diagnosable from the CLI.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function probe(file) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file,
  ]);
  const data = JSON.parse(stdout);
  const video = data.streams.find((s) => s.codec_type === "video");
  const audio = data.streams.find((s) => s.codec_type === "audio");
  return {
    duration: Number(data.format.duration),
    width: video?.width ?? null,
    height: video?.height ?? null,
    fps: video ? evalFps(video.avg_frame_rate) : null,
    hasAudio: Boolean(audio),
    videoCodec: video?.codec_name ?? null,
  };
}

function evalFps(rate) {
  if (!rate) return null;
  const [n, d] = rate.split("/").map(Number);
  return d ? Math.round((n / d) * 100) / 100 : null;
}

async function ffmpeg(args) {
  try {
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 1 << 26 });
  } catch (err) {
    const tail = (err.stderr ?? "").split("\n").slice(-8).join("\n");
    throw new Error(`ffmpeg failed: ${tail || err.message}`);
  }
}

/** Extract the last frame of a clip as PNG (the next clip's first frame). */
export async function extractLastFrame(file, outPng) {
  // -sseof seeks from the end; cheap even on long inputs.
  await ffmpeg(["-sseof", "-0.5", "-i", file, "-frames:v", "1", "-q:v", "2", outPng]);
}

/** Extract a frame at an absolute time (used for QC contact sheets). */
export async function extractFrameAt(file, seconds, outPng) {
  await ffmpeg(["-ss", String(seconds), "-i", file, "-frames:v", "1", "-q:v", "3", outPng]);
}

const RESOLUTIONS = {
  "720p": [1280, 720],
  "1080p": [1920, 1080],
  "720x1280": [720, 1280],
  "1080x1920": [1080, 1920],
};

export function resolutionSize(resolution, aspect) {
  if (RESOLUTIONS[resolution]) return RESOLUTIONS[resolution];
  const [w, h] = aspect === "9:16" ? [1080, 1920] : [1920, 1080];
  return [w, h];
}

/**
 * Normalise one clip to the project's canonical format: fixed size
 * (scale + pad), fixed fps, H.264 + AAC, 48 kHz stereo. Silent clips
 * get a silent track so the concat demuxer never sees mixed layouts.
 */
export async function normalizeClip(input, output, { width, height, fps, audioFadeSeconds = 0 }) {
  const info = await probe(input);
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setsar=1,format=yuv420p`;
  const args = ["-i", input];
  if (!info.hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
  args.push("-vf", vf, "-c:v", "libx264", "-preset", "medium", "-crf", "18");
  // Edge fades make the join between two clips sound like a crossfade
  // (fade-out of the previous clip + fade-in of the next) and remove
  // clicks from hard audio cuts. Applied only when requested.
  const fade = audioFadeSeconds > 0 && info.duration > audioFadeSeconds * 2
    ? ["-af", `afade=t=in:st=0:d=${audioFadeSeconds},afade=t=out:st=${(info.duration - audioFadeSeconds).toFixed(3)}:d=${audioFadeSeconds}`]
    : [];
  if (info.hasAudio) args.push(...fade, "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2");
  else args.push("-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "160k", "-shortest");
  args.push(output);
  await ffmpeg(args);
}

/** Mux an SRT file into the film as a soft (mov_text) subtitle track. */
export async function muxSubtitles(input, srtFile, output, { language = "und", title = "LoomShot subtitles" } = {}) {
  await ffmpeg([
    "-i", input, "-i", srtFile,
    "-map", "0", "-map", "1:0", "-c", "copy", "-c:s", "mov_text",
    "-metadata:s:s:0", `language=${language}`, "-metadata:s:s:0", `title=${title}`,
    output,
  ]);
}

/** Burn an SRT file into the picture (re-encodes video). */
export async function burnSubtitles(input, srtFile, output) {
  const escaped = srtFile.replaceAll("\\", "\\\\").replaceAll(":", "\\:").replaceAll("'", "\\'");
  await ffmpeg(["-i", input, "-vf", `subtitles='${escaped}'`, "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-c:a", "copy", output]);
}

/** Concatenate same-format files with the concat demuxer (stream copy). */
export async function concatFiles(listFile, output) {
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", output]);
}

/**
 * Final mix: lay a music track (looped, low volume) and/or a narration
 * track (full volume) under/over the film's own audio.
 */
export async function mixAudio(input, output, { music, musicVolume = 0.15, narration } = {}) {
  const args = ["-i", input];
  const filters = [];
  let labels = "[0:a]";
  let idx = 1;
  if (music) {
    args.push("-stream_loop", "-1", "-i", music);
    filters.push(`[${idx}:a]volume=${musicVolume}[mus]`);
    filters.push(`${labels}[mus]amix=inputs=2:duration=first:dropout_transition=2[a1]`);
    labels = "[a1]";
    idx += 1;
  }
  if (narration) {
    args.push("-i", narration);
    filters.push(`[${idx}:a]volume=1.0[nar]`);
    filters.push(`${labels}[nar]amix=inputs=2:duration=first:dropout_transition=2[aout]`);
    labels = "[aout]";
  }
  if (!filters.length) throw new Error("mixAudio called with neither music nor narration");
  args.push("-filter_complex", filters.join(";"), "-map", "0:v:0", "-map", labels, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", output);
  await ffmpeg(args);
}
