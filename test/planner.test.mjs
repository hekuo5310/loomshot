// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import test from "node:test";
import assert from "node:assert/strict";
import { planStoryboard, planChapters, snapDuration } from "../src/planner.mjs";
import { parseDuration } from "../src/cli.mjs";

const base = {
  title: "t", prompt: "a lighthouse at dawn", duration: 300,
  clipDuration: 8, clipDurations: [4, 6, 8], snapDurations: true,
  aspect: "16:9", resolution: "1080p", fps: 24,
};

test("5 minutes at 8s per clip plans 38 clips totalling 300s", () => {
  const sb = planStoryboard(base);
  assert.equal(sb.clips.length, 38);
  assert.equal(sb.totalDuration, 300);
  assert.equal(sb.clips[0].firstFrame, null);
  assert.equal(sb.clips[1].firstFrame, "frames/clip_0001_last.png");
  assert.equal(sb.clips.at(-1).duration, 4);
});

test("10 hours plans 4500 clips", () => {
  const sb = planStoryboard({ ...base, duration: 36000 });
  assert.equal(sb.clips.length, 4500);
  assert.equal(sb.totalDuration, 36000);
});

test("scene durations must sum to the target", () => {
  assert.throws(
    () => planStoryboard({ ...base, scenes: [{ title: "a", prompt: "x", duration: 10 }] }),
    /sum to 10s but target duration is 300s/
  );
});

test("multi-scene plans keep scene boundaries and chapters group by length", () => {
  const sb = planStoryboard({
    ...base, duration: 32,
    scenes: [
      { title: "a", prompt: "x", duration: 16 },
      { title: "b", prompt: "y", duration: 16 },
    ],
  });
  assert.equal(sb.clips.length, 4);
  assert.equal(sb.clips[2].sceneTitle, "b");
  assert.deepEqual(planChapters(sb, 16).map((c) => c.length), [2, 2]);
});

test("snapDuration picks the smallest offered length that covers the slice", () => {
  assert.equal(snapDuration(1), 4);
  assert.equal(snapDuration(5), 6);
  assert.equal(snapDuration(8), 8);
  assert.equal(snapDuration(9), 8);
});

test("parseDuration accepts s, m and h", () => {
  assert.equal(parseDuration("300"), 300);
  assert.equal(parseDuration("5m"), 300);
  assert.equal(parseDuration("10h"), 36000);
  assert.throws(() => parseDuration("soon"), /Bad duration/);
});
