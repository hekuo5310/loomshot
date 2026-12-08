// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * prompts.mjs — deterministic prompt construction for one clip.
 *
 * Gemini/Veo prompting works best with the five-part formula Google
 * recommends: [Cinematography] + [Subject] + [Action] + [Context] +
 * [Style & Ambiance]. LoomShot wraps the user's scene prompt with a
 * fixed style block (identical for every clip, to fight drift) and a
 * continuity block that depends on the clip's position in the chain.
 */

export const BEATS = [
  { until: 0.1, name: "opening", guidance: "Establishing shot: introduce the world, subject and mood clearly." },
  { until: 0.35, name: "development", guidance: "Develop the subject and setting; steady, confident camera work." },
  { until: 0.65, name: "progression", guidance: "Advance the action or journey; vary shot scale from the previous clip." },
  { until: 0.85, name: "climax", guidance: "The most dynamic and visually intense passage of the piece." },
  { until: 1.0, name: "resolution", guidance: "Settle the action; calm, conclusive framing that can end the piece." },
];

export function beatFor(position) {
  for (const beat of BEATS) if (position <= beat.until) return beat;
  return BEATS[BEATS.length - 1];
}

/**
 * Build the exact prompt text the operating agent pastes into Gemini.
 *
 * @param {object} config project config (style, aspect, negativePrompt)
 * @param {object} clip   storyboard clip entry
 * @returns {string}
 */
export function buildClipPrompt(config, clip) {
  const parts = [];
  if (config.style) parts.push(`Style (must stay identical across the whole film): ${config.style}.`);
  parts.push(clip.prompt);
  parts.push(beatFor(clip.position).guidance);
  if (clip.index > 0) {
    // The Gemini web app's video tool does not accept image input
    // (verified 2026-12-08), so projects on that surface set
    // config.framesToVideo = false and continuity is described in
    // words instead of referencing an attachment that is not there.
    parts.push(
      config.framesToVideo === false
        ? "Continuity: continue the same scene as the previous clip — same subject, same design, " +
            "same environment, same lighting and colour grade. No scene change."
        : "Continuity: begin exactly from the attached first frame — same subject, same outfit, " +
            "same environment, same lighting and colour grade. No jump cuts, no scene change at the start."
    );
  }
  if (clip.references?.length) {
    parts.push(
      "Use the attached reference images to keep the character, object and location designs consistent."
    );
  }
  parts.push(`Shot length ${clip.duration}s, aspect ratio ${config.aspect}, photorealistic motion, no text, no watermark overlays, no subtitles.`);
  if (config.negativePrompt) parts.push(`Avoid: ${config.negativePrompt}.`);
  return parts.join(" ");
}

/** Prompt used to generate a still reference/ingredient image in Gemini. */
export function buildReferencePrompt(config, asset) {
  const parts = [];
  if (config.style) parts.push(`Style: ${config.style}.`);
  parts.push(asset.prompt);
  parts.push("Single clear reference view, neutral background, full subject in frame, high detail. This image will be reused as a consistency reference for a long video.");
  return parts.join(" ");
}
