// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * drivers/playwright.mjs — OPTIONAL automated surface driver.
 *
 * Everything else in LoomShot works through the task protocol (an
 * operator runs the surface by hand or by agent). This driver is for
 * operators who explicitly want a browser robot on the Gemini web
 * app. It is deliberately an optional dependency: Playwright is NOT
 * in package.json. Install it yourself to use this driver:
 *
 *   npm i -D playwright && npx playwright install chromium
 *
 * Design constraints (non-negotiable):
 *   - It drives a persistent browser profile that the ACCOUNT HOLDER
 *     signed into manually (`--profile <dir>`). It never sees, asks
 *     for, or stores a password.
 *   - Sign-in walls, CAPTCHAs and quota walls raise BlockedError; the
 *     auto loop then marks the surface blocked and stops. Nothing is
 *     bypassed, retried around, or solved.
 *   - Gemini's web UI changes often, so every selector lives in one
 *     config object (DEFAULT_SELECTORS) meant to be adapted. When the
 *     UI drifts, failures here are loud and specific, never silent.
 */

import path from "node:path";
import { promises as fs } from "node:fs";
import { nextTask, completeTask, blockSurface } from "../driver.mjs";

export class BlockedError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "BlockedError";
    this.blocked = true;
  }
}

export const DEFAULT_SELECTORS = {
  url: "https://gemini.google.com/app",
  promptBox: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"][aria-label], textarea',
  fileInput: 'input[type="file"]',
  sendButton: 'button[aria-label*="Send"], button[aria-label*="发送"]',
  videoResult: "video",
  downloadButton: 'button[aria-label*="Download"], button[aria-label*="下载"]',
  // Text patterns that mean "stop and let the account holder decide".
  blockedPatterns: [
    /sign in|log in|登录/i,
    /verify (that )?you('| a)re human|captcha|人机验证/i,
    /you('| ha)ve reached your (daily )?limit|quota|rate limit|达到了.*上限|额度.*用完/i,
  ],
};

export async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    throw new Error(
      "Playwright is not installed. This driver is optional: run `npm i -D playwright && npx playwright install chromium` in your LoomShot checkout, or keep using the task protocol (`loomshot next`)."
    );
  }
}

export class PlaywrightSurface {
  constructor({ profileDir, headless = false, selectors = {}, timeoutMs = 600_000 } = {}) {
    if (!profileDir) throw new Error("PlaywrightSurface needs profileDir (a browser profile the account holder signed into).");
    this.profileDir = profileDir;
    this.headless = headless;
    this.selectors = { ...DEFAULT_SELECTORS, ...selectors };
    this.timeoutMs = timeoutMs;
    this.context = null;
  }

  async open() {
    const { chromium } = await loadPlaywright();
    this.context = await chromium.launchPersistentContext(this.profileDir, {
      headless: this.headless,
      acceptDownloads: true,
    });
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    return this;
  }

  async close() {
    await this.context?.close().catch(() => {});
    this.context = null;
  }

  async assertNotBlocked() {
    const url = this.page.url();
    if (/accounts\.google\.com|signin/i.test(url)) {
      throw new BlockedError(`Sign-in wall at ${url}. The account holder must sign in inside this browser profile.`);
    }
    const text = (await this.page.locator("body").innerText().catch(() => "")) || "";
    for (const pattern of this.selectors.blockedPatterns) {
      if (pattern.test(text)) throw new BlockedError(`Page matches a stop pattern (${pattern}): account-holder action required (sign-in, verification or quota).`);
    }
  }

  /** Generate one clip for a task; returns the downloaded file path. */
  async generate(task, inboxDir) {
    if (!this.context) await this.open();
    const page = this.page;
    const s = this.selectors;
    await page.goto(s.url, { waitUntil: "domcontentloaded" });
    await this.assertNotBlocked();

    const uploads = [task.attach.firstFrame, ...(task.attach.references ?? [])].filter(Boolean);
    if (uploads.length) {
      const input = page.locator(s.fileInput).first();
      if ((await input.count()) === 0) {
        throw new Error("Upload control not found on the page; adapt DEFAULT_SELECTORS.fileInput to the current Gemini UI.");
      }
      await input.setInputFiles(uploads);
    }

    const box = page.locator(s.promptBox).first();
    if ((await box.count()) === 0) throw new Error("Prompt box not found; adapt DEFAULT_SELECTORS.promptBox to the current Gemini UI.");
    await box.click();
    await page.keyboard.insertText(task.prompt);

    const downloadPromise = page.waitForEvent("download", { timeout: this.timeoutMs }).catch(() => null);
    const send = page.locator(s.sendButton).first();
    if ((await send.count()) > 0) await send.click();
    else await page.keyboard.press("Enter");

    // The generated video appears in-page; its download control is
    // what produces the file. Selector drift lands here as a timeout.
    const video = page.locator(s.videoResult).last();
    await video.waitFor({ state: "visible", timeout: this.timeoutMs });
    await this.assertNotBlocked();
    const dlButton = page.locator(s.downloadButton).last();
    if ((await dlButton.count()) > 0) await dlButton.click();

    const download = await downloadPromise;
    if (!download) throw new Error("No download was produced; adapt DEFAULT_SELECTORS.downloadButton to the current Gemini UI.");
    const dest = path.join(inboxDir, task.saveAs);
    await fs.mkdir(inboxDir, { recursive: true });
    await download.saveAs(dest);
    return dest;
  }
}

/**
 * The auto loop: lease -> generate -> submit, until the plan is done,
 * `maxClips` is reached, the surface is deferred (priority), or a
 * block condition stops it (the surface is then marked blocked).
 * `driver` is injectable, which is how the tests drive this loop.
 */
export async function runAuto(project, { surface = "gemini-web", maxClips = Infinity, driver } = {}) {
  const inboxDir = path.join(project.dir, "inbox");
  let completed = 0;
  while (completed < maxClips) {
    const task = await nextTask(project, { surface });
    if (!task) return { completed, stopped: "all-done" };
    if (task.deferred) return { completed, stopped: "deferred", reason: task.reason };
    try {
      const file = await driver.generate(task, inboxDir);
      await completeTask(project, task.clipId, file);
      completed += 1;
    } catch (err) {
      if (err instanceof BlockedError || err.blocked) {
        await blockSurface(project, surface, err.message);
        return { completed, stopped: "blocked", reason: err.message };
      }
      throw err;
    }
  }
  return { completed, stopped: "max-clips" };
}
