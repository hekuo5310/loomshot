// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * quota.mjs — multi-account quota scheduling.
 *
 * The binding constraint on long films is generation quota, not
 * compute. Given the accounts available (each with a surface and a
 * daily clip budget), this module lays the remaining clips over
 * calendar days, highest-priority surface first, and answers the two
 * questions that matter: who generates what on which day, and when
 * will the film be fully generated?
 *
 * Accounts come from config.accounts:
 *   [{ id: "main", surface: "gemini-web", dailyClips: 100 }, ...]
 * or from CLI flags (--daily-web / --daily-antigravity), which build
 * one synthetic account per surface. Blocked surfaces are skipped.
 */

import { surfaceOrder, isBlocked } from "./driver.mjs";
import { progress } from "./manifest.mjs";

export function accountsFromConfig(project, { dailyWeb, dailyAntigravity, dailyFlow } = {}) {
  if (project.config.accounts?.length) return project.config.accounts;
  const accounts = [];
  if (dailyWeb) accounts.push({ id: "web-1", surface: "gemini-web", dailyClips: dailyWeb });
  if (dailyFlow) accounts.push({ id: "flow-1", surface: "flow", dailyClips: dailyFlow });
  if (dailyAntigravity) accounts.push({ id: "antigravity-1", surface: "antigravity", dailyClips: dailyAntigravity });
  return accounts;
}

/**
 * Lay `remainingClips` over days. Returns
 * { days: [{ date, assignments: [{ account, surface, clips }], total }],
 *   totalDays, finishDate }
 */
export function buildSchedule(project, accounts, { startDate = new Date(), remainingClips } = {}) {
  const order = surfaceOrder(project);
  const usable = accounts
    .filter((a) => a.dailyClips > 0 && order.includes(a.surface) && !isBlocked(project, a.surface))
    .sort((a, b) => order.indexOf(a.surface) - order.indexOf(b.surface));
  if (!usable.length) throw new Error("No usable accounts: configure config.accounts or pass --daily-web / --daily-antigravity, and make sure the surfaces are not blocked.");

  let remaining = remainingClips ?? (() => { const p = progress(project.storyboard); return p.total - p.done; })();
  const days = [];
  const cursor = new Date(startDate);
  cursor.setHours(0, 0, 0, 0);
  while (remaining > 0) {
    const assignments = [];
    for (const account of usable) {
      if (remaining <= 0) break;
      const clips = Math.min(account.dailyClips, remaining);
      assignments.push({ account: account.id, surface: account.surface, clips });
      remaining -= clips;
    }
    const date = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-${String(cursor.getDate()).padStart(2, "0")}`;
    days.push({ date, assignments, total: assignments.reduce((s, a) => s + a.clips, 0) });
    cursor.setDate(cursor.getDate() + 1);
  }
  return { days, totalDays: days.length, finishDate: days.at(-1)?.date ?? null };
}
