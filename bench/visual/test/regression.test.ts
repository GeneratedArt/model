import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { sha256 } from "../../../packages/contracts/src/index.ts";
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

test("transparent RGB stays exact evidence and drops out of appearance on a matte", () => {
  const profile: Surface = { ...surface, width: 1, height: 1, alpha: "straight" };
  const rgba = (r: number, a: number) =>
    fingerprint(
      encodePng({
        width: 1,
        height: 1,
        rgba: Uint8Array.of(r, 0, 0, a),
      }),
      profile,
    );
  const a = rgba(255, 0),
    b = rgba(0, 0),
    c = rgba(255, 128);
  const hidden = compareVisual(a, b, { ...policy, matte: "white" });
  assert.equal(hidden.pixelIdentity, false);
  assert.equal(hidden.oklab, 0);
  assert.equal(hidden.outcome, "visual_regression");
  const visible = compareVisual(a, c, { ...policy, matte: "white" });
  assert.ok((visible.oklab ?? 0) > 0.1);
  assert.equal(compareVisual(a, c, policy).oklab, null);
});

test("profile signalling is checked against the declared display space and the embedded digest", () => {
  const bytes = encodePng(image);
  const chunk = (type: string, payload: Uint8Array) => {
    const data = Buffer.concat([Buffer.from(type), payload]);
    const header = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    checksum.writeUInt32BE(crc32(data));
    return Buffer.concat([header, data, checksum]);
  };
  const tagged = (type: string, payload: Uint8Array) =>
    Buffer.concat([bytes.subarray(0, 33), chunk(type, payload), bytes.subarray(33)]);
  const p3 = tagged("cICP", Uint8Array.of(12, 13, 0, 1));
  assert.throws(() => fingerprint(p3, surface), /visual_profile_mismatch/u);
  const wide = { ...surface, profile: "display-p3" } as const;
  const b = fingerprint(p3, wide);
  const comparison = compareVisual(b, b, policy);
  assert.equal(comparison.oklab, 0);
  assert.deepEqual(comparison.perceptualBasis, { profile: "display-p3", matte: null });
  const declaredOnly = fingerprint(bytes, wide);
  assert.equal(compareVisual(declaredOnly, declaredOnly, policy).oklab, null);

  const profile = Buffer.alloc(132);
  profile.writeUInt32BE(132);
  profile.write("RGB ", 16);
  profile.write("acsp", 36);
  const icc = tagged(
    "iCCP",
    Buffer.concat([Buffer.from("Synthetic RGB\0\0"), deflateSync(profile)]),
  );
  const digest = sha256(profile);
  assert.throws(() => fingerprint(icc, surface), /visual_profile_mismatch/u);
  assert.throws(
    () => fingerprint(bytes, { ...surface, iccDigest: digest }),
    /visual_profile_mismatch/u,
  );
  assert.equal(fingerprint(icc, { ...surface, iccDigest: digest }).tagged.kind, "icc");
});
