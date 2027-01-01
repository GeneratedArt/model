import assert from "node:assert/strict";
import { test } from "node:test";
import { approveBrief } from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { planApprovedImage } from "../src/approved-image.ts";
import { rasterComposition, vectorComposition } from "../src/composition.ts";

const brief = parseBrief("Three blue forms circle an empty centre; use no red", "en");

test("an approved brief keeps its count, circular shape, exclusions and editable copy", () => {
  const approved = approveBrief(brief, 1);
  const choice = planApprovedImage(approved, {
    medium: "svg",
    dimensions: [320, 192],
    seed: 210,
    copy: "ORBIT TIDE",
  });
  assert.equal(choice.plan.approvedBrief, approved.approvedDigest);
  assert.equal(choice.plan.counts["form"], 3);
  assert.equal(choice.plan.layers.length, 4);
  assert.equal(
    choice.plan.layers[0]?.bounds[2],
    ((choice.plan.layers[0]?.bounds[3] ?? 0) * 192) / 320,
  );
  assert.equal(choice.plan.clear.length, 1);
  const svg = vectorComposition(choice.plan).svg;
  assert.match(svg, /data-subject="copy"/u);
  assert.match(svg, /aria-label="ORBIT TIDE"/u);
  assert.doesNotMatch(svg, /<image/u);
  assert.throws(
    () =>
      planApprovedImage(
        { ...approved, approvedDigest: "invalid" },
        {
          medium: "svg",
          dimensions: [320, 192],
          seed: 210,
        },
      ),
    /stale_approval/u,
  );
  const moving = choice.plan.layers.find(({ id }) => id === "form-1");
  assert.ok(moving);
  const [x, y, w, h] = moving.bounds;
  assert.throws(
    () =>
      rasterComposition(choice.plan, {
        camera: { x: 0, y: 0, zoom: 1 },
        poses: new Map([
          [moving.id, { x: 0.5 - x - w / 2, y: 0.5 - y - h / 2, angle: 0, scale: 1, opacity: 1 }],
        ]),
      }),
    /animated_negative_space_occupied/u,
  );
});

test("a reviewed layout is refused when the lane cannot honor its requested structure", () => {
  const withCube = approveBrief(
    {
      ...brief,
      features: [
        ...brief.features,
        {
          field: "geometry",
          value: "cube",
          origin: "inferred",
          sourceSpan: null,
          confidence: "unavailable",
        },
      ],
    },
    1,
  );
  assert.throws(
    () => planApprovedImage(withCube, { medium: "svg", dimensions: [96, 64], seed: 1 }),
    /unsupported_approved_image_layout/u,
  );
});
