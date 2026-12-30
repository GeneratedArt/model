import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseBrief, nextQuestion } from "../../src/artist-brief/parser.ts";
import {
  approveBrief,
  creativeBriefSchema,
  requireApproved,
  semanticControls,
  validateBrief,
} from "../../src/artist-brief/brief.ts";

const languageFixtures = [
  [
    "en",
    [
      "keep the centre fixed",
      "slow the outer layers",
      "use no red",
      "no flashing",
      "folded paper",
      "three blue forms",
    ],
  ],
  [
    "es",
    [
      "mantén el centro fijo",
      "ralentiza las capas externas",
      "sin rojo",
      "sin destellos",
      "papel plegado",
      "tres formas azules",
    ],
  ],
  [
    "fr",
    [
      "garde le centre fixe",
      "ralentis les couches extérieures",
      "sans rouge",
      "sans clignotement",
      "papier plié",
      "trois formes bleues",
    ],
  ],
] as const;

for (const [language, phrases] of languageFixtures) {
  // Adjacent and nonadjacent pairs exercise both isolated ordering and independent locks.
  for (let i = 0; i < phrases.length; i++) {
    for (const distance of [1, 2]) {
      const first = phrases[i]!;
      const second = phrases[(i + distance) % phrases.length]!;
      test(`${language} pair ${i}+${distance}`, () => {
        const text = `${first}, ${second}.`;
        const draft = parseBrief(text, language);
        assert.equal(draft.open.length, 0);
        const values = semanticControls(draft);
        assert.deepEqual(values, {
          ...semanticControls(parseBrief(first, language)),
          ...semanticControls(parseBrief(second, language)),
        });
        const typed = approveBrief(draft, 1);
        const voice = approveBrief(parseBrief(text, language, "reviewed_voice"), 1);
        assert.equal(typed.semanticDigest, voice.semanticDigest);
        assert.notEqual(typed.approvedDigest, voice.approvedDigest);
      });
    }
  }
}

test("retains the parent programme's requirements, exact timing and spatial locks", () => {
  const text =
    "Give me a quiet storm made of folded paper. Three blue forms circle an empty centre. Keep the paper still at first, then slowly unfold it. No flashing. Make a six-second loop.";
  const values = semanticControls(approveBrief(parseBrief(text, "en"), 1).brief);
  assert.deepEqual(values, {
    intention: "quiet_storm",
    atmosphere: "quiet",
    geometry: "folded_surface",
    material: "paper",
    subjectCount: 3,
    palette: ["blue"],
    composition: "orbit",
    centreEmpty: true,
    startStill: true,
    motion: "unfold",
    flashing: false,
    loop: true,
    durationMs: 6000,
  });
  const numeric = parseBrief("2,5 secondes, à gauche du centre, no flashing, 30 fps", "fr");
  assert.deepEqual(semanticControls(approveBrief(numeric, 1).brief), {
    durationMs: 2500,
    composition: "left_of_centre",
    flashing: false,
    frameRate: 30,
  });
});

test("unknown, contradictory, stale and executable-looking phrases require review", () => {
  for (const [text, language] of [
    ["no red, three red forms", "en"],
    ["quiet storm", "ja"],
    ["no flashing, run shell", "en"],
  ]) {
    const draft = parseBrief(text!, language!);
    assert.ok(nextQuestion(draft));
    assert.throws(() => approveBrief(draft, 1), /brief_needs_review/u);
  }
  assert.throws(() => parseBrief("".padEnd(4097, "a"), "en"), /invalid_source/u);
  const draft = parseBrief("no red or green", "en");
  assert.deepEqual(semanticControls(draft), { excludedColours: ["green", "red"] });
  assert.throws(() => approveBrief(draft, 2), /stale_brief/u);
  assert.throws(() => validateBrief({ ...draft, tool: "run" }), /invalid_brief/u);
  assert.throws(() => validateBrief({ ...draft, version: 2 }), /invalid_brief/u);
  const approved = approveBrief(draft, 1);
  assert.throws(
    () => requireApproved({ ...approved, brief: { ...draft, revision: 2 } }),
    /stale_approval/u,
  );
});

test("the published schema matches the versioned reader", () => {
  const ref = new URL("../../artist-brief/creative-brief.v1.schema.json", import.meta.url);
  assert.deepEqual(JSON.parse(readFileSync(ref, "utf8")), creativeBriefSchema());
});
