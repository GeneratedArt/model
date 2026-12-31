import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePng } from "../../browser/src/png.ts";
import {
  compareVisual,
  fingerprint,
  reviewState,
  type Policy,
  type Surface,
} from "../src/regression.ts";

const surface: Surface = {
  width: 12,
  height: 10,
  profile: "srgb",
  iccDigest: null,
  alpha: "opaque",
  frame: 0,
};
const policy: Policy = { version: 1, channelDelta: 0, changedShare: 0, maxOklab: 0, minSsim: 1 };
const image = {
  width: 12,
  height: 10,
  rgba: Uint8Array.from({ length: 480 }, (_, i) => (i % 4 === 3 ? 255 : i % 255)),
};
test("re-encoded identical pixels pass and a localized defect has exact coordinates", () => {
  const a = fingerprint(encodePng(image, 0), surface),
    b = fingerprint(encodePng(image, 9), surface);
  const compared = compareVisual(a, b, policy);
  assert.equal(compared.outcome, "within_policy");
  assert.equal(compared.byteIdentity, false);
  assert.equal(compared.pixelIdentity, true);
  const changed = Uint8Array.from(image.rgba);
  changed[(4 * 12 + 3) * 4] = 0;
  const fault = compareVisual(
    a,
    fingerprint(encodePng({ ...image, rgba: changed }), surface),
    policy,
  );
  assert.equal(fault.outcome, "visual_regression");
  assert.equal(fault.exactChanged, 1);
  assert.deepEqual(fault.bounds, { left: 3, top: 4, right: 4, bottom: 5 });
});
test("profile, alpha and frame differences never disappear into similarity", () => {
  const data = encodePng(image),
    a = fingerprint(data, surface);
  assert.equal(
    compareVisual(a, fingerprint(data, { ...surface, profile: "display-p3" }), policy).outcome,
    "incompatible_profile",
  );
  assert.equal(
    compareVisual(a, fingerprint(data, { ...surface, frame: 1 }), policy).outcome,
    "incompatible_profile",
  );
  assert.throws(() => fingerprint(data, { ...surface, width: 13 }), /render_size_mismatch/u);
  const changed = Uint8Array.from(image.rgba);
  changed[3] = 0;
  assert.throws(
    () => fingerprint(encodePng({ ...image, rgba: changed }), surface),
    /unexpected_alpha/u,
  );
  assert.equal(reviewState([]).status, "pending");
  const approved = {
    reviewer: "a",
    independent: true,
    seconds: 10,
    preference: "reference",
    veto: false,
  } as const;
  const conflicted = { ...approved, reviewer: "b", preference: "sample", veto: true } as const;
  assert.equal(reviewState([approved, conflicted]).status, "artist-veto");
  assert.equal(reviewState([approved, conflicted]).disagreement, true);
});
