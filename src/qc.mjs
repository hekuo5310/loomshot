// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * qc.mjs — quality control over finished clips.
 *
 * Two checks, both cheap enough to run over thousands of clips:
 *
 *   1. Black-segment detection (ffmpeg `blackdetect`): a clip is
 *      flagged when it contains a black run longer than
 *      `blackSeconds` (default 1s) or when black covers more than
 *      `blackRatio` (default 25%) of its duration. Failed generations
 *      and broken downloads very often fail exactly this way.
 *   2. Contact sheets: one mid-clip frame per finished clip, tiled
 *      into paginated sheets (max 100 frames per sheet) under qc/,
 *      so a human or an AI can eyeball hundreds of clips per image
 *      and spot drift, wrong subjects or broken frames.
 *
 * Results land in qc/report.json. Flagged clips are reported, not
 * silently discarded; `failFlagged` (CLI: qc --fail-flagged) marks
 * them failed so `next` re-issues them.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import path from "node:path";
import { extractFrameAt } from "./ffmpeg.mjs";
import { writeJson, markClip } from "./manifest.mjs";

const run = promisify(execFile);

/** Parse blackdetect output into [{start, end, duration}] seconds. */
export function parseBlackSegments(stderr) {
  const segments = [];
  const re = /black_start:([\d.]+) black_end:([\d.]+) black_duration:([\d.]+)/g;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    segments.push({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]) });
  }
  return segments;
}

export async function detectBlackSegments(file, { minDuration = 0.3, pixThreshold = 0.1 } = {}) {
  try {
    const { stderr } = await run("ffmpeg", ["-hide_banner", "-i", file, "-vf", `blackdetect=d=${minDuration}:pix_th=${pixThreshold}`, "-an", "-f", "null", "-"], { maxBuffer: 1 << 26 });
    return parseBlackSegments(stderr ?? "");
  } catch (err) {
    return parseBlackSegments(err.stderr ?? "");
  }
}

export function assessClip(info, segments, { blackSeconds = 1, blackRatio = 0.25 } = {}) {
  const blackTotal = segments.reduce((s, x) => s + x.duration, 0);
  const longest = segments.reduce((s, x) => Math.max(s, x.duration), 0);
  const ratio = info.duration ? blackTotal / info.duration : 0;
  return {
    blackSegments: segments,
    blackTotal,
    flagged: longest > blackSeconds || ratio > blackRatio,
    reason: longest > blackSeconds ? `black run of ${longest.toFixed(2)}s` : ratio > blackRatio ? `black covers ${(ratio * 100).toFixed(0)}% of the clip` : null,
  };
}

export async function runQc(project, { blackSeconds = 1, blackRatio = 0.25, sheetSize = 100, failFlagged = false } = {}) {
  const { dir, storyboard } = project;
  const qcDir = path.join(dir, "qc");
  const framesDir = path.join(qcDir, "frames");
  await fs.mkdir(framesDir, { recursive: true });

  const done = storyboard.clips.filter((c) => c.status === "done");
  const results = [];
  for (const [i, clip] of done.entries()) {
    const file = path.join(dir, clip.file);
    const segments = await detectBlackSegments(file);
    const assessment = assessClip({ duration: clip.actualDuration ?? clip.duration }, segments, { blackSeconds, blackRatio });
    results.push({ clipId: clip.id, ...assessment });
    // Sequential frame names keep the tile order identical to the film order.
    await extractFrameAt(file, (clip.actualDuration ?? clip.duration) / 2, path.join(framesDir, `f_${String(i).padStart(5, "0")}.jpg`));
    if (failFlagged && assessment.flagged) {
      await markClip(dir, storyboard, clip.id, { status: "failed", file: null, error: `QC flagged: ${assessment.reason}` });
    }
  }

  const sheets = await buildContactSheets(framesDir, qcDir, done.length, sheetSize);
  const report = {
    generatedAt: new Date().toISOString(),
    clipsChecked: results.length,
    flagged: results.filter((r) => r.flagged).map((r) => ({ clipId: r.clipId, reason: r.reason })),
    sheets,
    results,
  };
  await writeJson(path.join(qcDir, "report.json"), report);
  return report;
}

async function buildContactSheets(framesDir, qcDir, count, sheetSize) {
  const sheets = [];
  const pages = Math.ceil(count / sheetSize);
  for (let page = 0; page < pages; page++) {
    const inPage = Math.min(sheetSize, count - page * sheetSize);
    const cols = Math.ceil(Math.sqrt(inPage));
    const rows = Math.ceil(inPage / cols);
    const out = path.join(qcDir, `contact_${String(page + 1).padStart(3, "0")}.png`);
    try {
      await run("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-start_number", String(page * sheetSize),
        "-i", path.join(framesDir, "f_%05d.jpg"),
        "-vf", `scale=320:180,tile=${cols}x${rows}:margin=4:padding=4`,
        "-frames:v", "1", out,
      ]);
      sheets.push(path.relative(qcDir, out) ? `qc/${path.basename(out)}` : out);
    } catch {
      /* a page that fails to render is reported by its absence */
    }
  }
  return sheets;
}
