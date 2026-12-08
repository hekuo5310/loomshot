#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * LoomShot CLI — weave Gemini-generated shots into long-form video.
 *
 *   loomshot init   <dir> --prompt "..." --duration 300 [options]
 *   loomshot plan   <dir>                     (re)build the storyboard
 *   loomshot next   <dir> [--surface gemini-web|antigravity]
 *                                             lease the next task (web preferred,
 *                                             Antigravity in parallel / on takeover)
 *   loomshot submit <dir> <clipId> <file>     accept a downloaded clip
 *   loomshot fail   <dir> <clipId> <reason>   mark a clip failed (will be retried by `next`)
 *   loomshot block  <dir> <surface> [reason]  mark a surface blocked (quota/sign-in wall),
 *                                             releasing its leases to the other surface
 *   loomshot unblock <dir> <surface>          clear a block
 *   loomshot status <dir>                     progress report (incl. per-surface leases)
 *   loomshot stitch <dir> [--music f] [--narration f]
 *
 * Durations accept seconds (300), minutes (5m) or hours (2h, 10h).
 */

import path from "node:path";
import { initProject, loadProject, saveStoryboard, progress, getClip } from "./manifest.mjs";
import { planStoryboard, planChapters } from "./planner.mjs";
import { nextTask, completeTask, failTask, blockSurface, unblockSurface, surfaceOrder, isBlocked, expireStaleLeases } from "./driver.mjs";
import { stitch } from "./stitch.mjs";
import { runQc } from "./qc.mjs";
import { writeSrt } from "./subtitles.mjs";
import { accountsFromConfig, buildSchedule } from "./quota.mjs";
import { writeJson } from "./manifest.mjs";

export function parseDuration(value) {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(String(value).trim());
  if (!m) throw new Error(`Bad duration: ${value} (use 300, 5m or 2h)`);
  const n = Number(m[1]);
  return Math.round(m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : n);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
    else positional.push(a);
  }
  return { positional, flags };
}

async function cmdInit(dir, flags) {
  if (!flags.prompt && !flags.scenes) throw new Error("init needs --prompt \"...\" or --scenes <file.json>");
  const config = {
    title: flags.title ?? "Untitled LoomShot film",
    slug: flags.slug ?? "film",
    prompt: flags.prompt ?? null,
    scenes: flags.scenes ? JSON.parse(await (await import("node:fs/promises")).readFile(flags.scenes, "utf8")) : null,
    duration: parseDuration(flags.duration ?? "5m"),
    // The Gemini web app currently generates fixed 10s clips (Omni,
    // verified 2026-12-08); Veo-era surfaces offered 4/6/8s. Override
    // with --clip / --clip-lengths when your surface differs.
    clipDuration: Number(flags.clip ?? 10),
    clipDurations: flags["clip-lengths"] ? flags["clip-lengths"].split(",").map(Number) : [10],
    framesToVideo: flags["no-frames"] ? false : true,
    snapDurations: flags["no-snap"] ? false : true,
    aspect: flags.aspect ?? "16:9",
    resolution: flags.resolution ?? "1080p",
    fps: Number(flags.fps ?? 24),
    chapterSeconds: parseDuration(flags.chapter ?? "10m"),
    style: flags.style ?? "",
    negativePrompt: flags.negative ?? "",
    references: [],
    // Generation surfaces in priority order: the Gemini web app is
    // preferred; Antigravity works in parallel and takes over when
    // the web surface is busy or blocked. --surfaces antigravity
    // restricts the project to a single surface.
    surfaces: flags.surfaces ? flags.surfaces.split(",").map((s) => s.trim()) : ["gemini-web", "flow", "antigravity"],
    leaseMinutes: Number(flags["lease-minutes"] ?? 30),
    accounts: [], // [{ id, surface, dailyClips }] — used by `loomshot schedule`; edit loomshot.json to fill in
  };
  await initProject(dir, config);
  const storyboard = planStoryboard(config);
  await saveStoryboard(dir, storyboard);
  const p = progress(storyboard);
  console.log(`Project created in ${dir}`);
  console.log(`Target ${config.duration}s -> ${p.total} clips (${storyboard.totalDuration}s planned), ${planChapters(storyboard, config.chapterSeconds).length} chapter(s).`);
  console.log("Next: generate reference images into assets/ if needed, then run `loomshot next`.");
}

async function cmdPlan(dir) {
  const project = await loadProject(dir);
  project.storyboard = planStoryboard(project.config);
  await saveStoryboard(dir, project.storyboard);
  console.log(`Storyboard rebuilt: ${project.storyboard.clips.length} clips, ${project.storyboard.totalDuration}s.`);
}

async function cmdNext(dir, flags) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  const surface = flags.surface ?? "gemini-web";
  const task = await nextTask(project, { surface });
  if (!task) {
    console.log("All clips are done. Run `loomshot stitch`.");
    return;
  }
  if (task.deferred) {
    console.log(JSON.stringify(task, null, 2));
    return;
  }
  console.log(JSON.stringify(task, null, 2));
}

async function cmdBlock(dir, surface, reason, unblock = false) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  if (!surface) throw new Error("Usage: loomshot block <dir> <surface> [reason] / loomshot unblock <dir> <surface>");
  if (unblock) {
    await unblockSurface(project, surface);
    console.log(`${surface} unblocked.`);
  } else {
    await blockSurface(project, surface, reason ?? "unspecified");
    console.log(`${surface} blocked (${reason ?? "unspecified"}); its leases were released to the other surface.`);
  }
}

async function cmdSubmit(dir, clipId, file) {
  const project = await loadProject(dir);
  const { info } = await completeTask(project, clipId, path.resolve(file));
  const p = progress(project.storyboard);
  console.log(`Accepted ${clipId} (${info.duration.toFixed(2)}s, ${info.width}x${info.height}). Progress: ${p.done}/${p.total} clips, ${p.doneSeconds}/${p.totalSeconds}s.`);
}

async function cmdFail(dir, clipId, reason) {
  const project = await loadProject(dir);
  await failTask(project, clipId, reason ?? "unspecified");
  console.log(`${clipId} marked failed; it will be offered again by \`loomshot next\`.`);
}

async function cmdStatus(dir) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  if (expireStaleLeases(project)) await saveStoryboard(dir, project.storyboard);
  const p = progress(project.storyboard);
  console.log(`${project.config.title}: ${p.done}/${p.total} clips done (${p.doneSeconds}/${p.totalSeconds}s), ${p.pending} pending, ${p.in_progress} in progress, ${p.failed} failed.`);
  for (const surface of surfaceOrder(project)) {
    const leased = project.storyboard.clips.filter((c) => c.status === "in_progress" && c.surface === surface).map((c) => c.id);
    const produced = project.storyboard.clips.filter((c) => c.producedBy === surface).length;
    console.log(`  surface ${surface}: ${isBlocked(project, surface) ? "BLOCKED" : "active"}, leasing ${leased.join(", ") || "nothing"}, produced ${produced} clip(s).`);
  }
  const failed = project.storyboard.clips.filter((c) => c.status === "failed");
  for (const c of failed.slice(0, 10)) console.log(`  failed ${c.id}: ${c.error}`);
}

async function cmdStitch(dir, flags) {
  const project = await loadProject(dir);
  const result = await stitch(project, {
    music: flags.music ? path.resolve(flags.music) : undefined,
    narration: flags.narration ? path.resolve(flags.narration) : undefined,
    musicVolume: flags["music-volume"] ? Number(flags["music-volume"]) : undefined,
    force: Boolean(flags.force),
    audioFadeSeconds: flags["audio-fade"] ? Number(flags["audio-fade"]) : 0,
    subtitles: flags["burn-subtitles"] ? "burn" : flags.subtitles ? "mux" : null,
  });
  console.log(`Film written: ${result.finalPath}`);
  console.log(`Duration ${result.duration.toFixed(1)}s, ${result.width}x${result.height}, ${result.chapters} chapter(s).`);
  if (result.subtitleFile) console.log(`Subtitles: ${result.subtitleFile}`);
}

async function cmdQc(dir, flags) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  const report = await runQc(project, { failFlagged: Boolean(flags["fail-flagged"]) });
  console.log(`QC: checked ${report.clipsChecked} clip(s), flagged ${report.flagged.length}.`);
  for (const f of report.flagged) console.log(`  flagged ${f.clipId}: ${f.reason}`);
  console.log(`Contact sheets: ${report.sheets.join(", ") || "none"} (in qc/), full report: qc/report.json`);
  if (flags["fail-flagged"] && report.flagged.length) console.log("Flagged clips were marked failed and will be re-issued by `loomshot next`.");
}

async function cmdSubtitles(dir) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  const out = path.join(dir, "out", `${project.config.slug ?? "film"}.srt`);
  await (await import("node:fs/promises")).mkdir(path.join(dir, "out"), { recursive: true });
  const cues = await writeSrt(project.storyboard, out);
  console.log(`Wrote ${cues.length} cue(s) to ${out}`);
}

async function cmdSchedule(dir, flags) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  const accounts = accountsFromConfig(project, {
    dailyWeb: flags["daily-web"] ? Number(flags["daily-web"]) : undefined,
    dailyFlow: flags["daily-flow"] ? Number(flags["daily-flow"]) : undefined,
    dailyAntigravity: flags["daily-antigravity"] ? Number(flags["daily-antigravity"]) : undefined,
  });
  const schedule = buildSchedule(project, accounts, {
    startDate: flags.from ? new Date(`${flags.from}T00:00:00`) : new Date(),
  });
  for (const day of schedule.days) {
    console.log(`${day.date}: ${day.assignments.map((a) => `${a.account} (${a.surface}) x${a.clips}`).join(", ")} = ${day.total} clip(s)`);
  }
  console.log(`Total: ${schedule.totalDays} day(s), finish ${schedule.finishDate}.`);
  await writeJson(path.join(dir, "tasks", "schedule.json"), schedule);
}

async function cmdAuto(dir, flags) {
  const project = await loadProject(dir);
  if (!project.storyboard) throw new Error("No storyboard yet: run `loomshot plan` first.");
  const { PlaywrightSurface, runAuto } = await import("./drivers/playwright.mjs");
  const surface = flags.surface ?? "gemini-web";
  const driver = new PlaywrightSurface({
    profileDir: flags.profile ? path.resolve(flags.profile) : path.join(dir, ".browser-profile"),
    headless: Boolean(flags.headless),
  });
  try {
    const result = await runAuto(project, {
      surface,
      maxClips: flags.max ? Number(flags.max) : Infinity,
      driver,
    });
    console.log(`Auto run finished: ${result.completed} clip(s) completed, stopped: ${result.stopped}${result.reason ? ` (${result.reason})` : ""}.`);
  } finally {
    await driver.close();
  }
}

const USAGE = `LoomShot — weave Gemini-generated shots into long-form video.
Usage: loomshot <init|plan|next|submit|fail|status|stitch|qc|subtitles|schedule|auto|block|unblock> <project-dir> [args]
  stitch flags: --music f --narration f --audio-fade 0.3 --subtitles (mux) --burn-subtitles --force
  qc flags: --fail-flagged        schedule flags: --daily-web N --daily-flow N --daily-antigravity N [--from YYYY-MM-DD]
  auto flags: --surface s --max N --profile dir [--headless]  (optional Playwright driver)`;

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  const dir = positional[0] ? path.resolve(positional[0]) : null;
  switch (command) {
    case "init": return cmdInit(dir, flags);
    case "plan": return cmdPlan(dir);
    case "next": return cmdNext(dir, flags);
    case "block": return cmdBlock(dir, positional[1], positional.slice(2).join(" ") || undefined);
    case "unblock": return cmdBlock(dir, positional[1], undefined, true);
    case "submit": return cmdSubmit(dir, positional[1], positional[2]);
    case "fail": return cmdFail(dir, positional[1], positional[2]);
    case "status": return cmdStatus(dir);
    case "stitch": return cmdStitch(dir, flags);
    case "qc": return cmdQc(dir, flags);
    case "subtitles": return cmdSubtitles(dir);
    case "schedule": return cmdSchedule(dir, flags);
    case "auto": return cmdAuto(dir, flags);
    default:
      console.log(USAGE);
      if (command && command !== "help") process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
