import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateManifest } from "@generatedart/artwork-manifest";
import {
  compose,
  decodeSrgb,
  encodeSrgb,
  euler,
  identity,
  largestDifference,
  motionPose,
  multiply,
  orthographic,
  perspective,
  rotation,
  sceneFiles,
  sceneManifest,
  toneMap,
  toPixel,
  toScreen,
  transformsPose,
  view,
} from "../src/index.ts";
import type { EulerOrder, Mat4, Vec3 } from "../src/index.ts";

const apply = (m: Mat4, p: Vec3) =>
  [0, 1, 2].map((r) => m[r]! * p[0] + m[r + 4]! * p[1] + m[r + 8]! * p[2] + m[r + 12]!);
const close = (a: number[], b: number[], within = 1e-12) => {
  a.forEach((v, i) => {
    assert.ok(Math.abs(v - b[i]!) <= within, `${a.join()} is not ${b.join()}`);
  });
};

describe("transform model", () => {
  it("turns axes by the right hand rule", () => {
    const quarter = Math.PI / 2;
    close(apply(rotation([0, 0, 1], quarter), [1, 0, 0]), [0, 1, 0]);
    close(apply(rotation([1, 0, 0], quarter), [0, 1, 0]), [0, 0, 1]);
    close(apply(rotation([0, 1, 0], quarter), [0, 0, 1]), [1, 0, 0]);
  });
  it("scales first, then rotates, then moves", () => {
    const m = compose([10, 0, 0], rotation([0, 0, 1], Math.PI / 2), [2, 1, 1]);
    close(apply(m, [1, 0, 0]), [10, 2, 0]);
  });
  it("applies the last letter of an Euler order first", () => {
    const q = Math.PI / 2;
    close(apply(euler([q, 0, q], "XYZ"), [1, 0, 0]), [0, 0, 1]);
    close(apply(euler([q, 0, q], "ZYX"), [1, 0, 0]), [0, 1, 0]);
    const orders: EulerOrder[] = ["XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX"];
    const all = orders.map((o) => euler([0.3, 0.5, -0.2], o));
    all.forEach((a, i) => {
      for (const b of all.slice(i + 1)) assert.ok(largestDifference(a, b) > 0.01);
      const transpose = Array.from({ length: 16 }, (_, k) => a[(k % 4) * 4 + Math.floor(k / 4)]!);
      assert.ok(largestDifference(multiply(a, transpose), identity) < 1e-12);
    });
  });
  it("projects known points", () => {
    const clip = multiply(perspective(90, 2, 1, 100), view([0, 0, 5], [0, 0, 0]));
    // Five units away with a 90 degree field, the half height is five.
    assert.deepEqual(toPixel(clip, [0, 0, 0], 200, 100), { x: 100, y: 50 });
    const corner = toPixel(clip, [10, 5, 0], 200, 100)!;
    close([corner.x, corner.y], [200, 0], 1e-9);
    assert.equal(toPixel(clip, [0, 0, 6], 200, 100), null);
    const flat = toPixel(orthographic(0, 4, 2, 0, -1, 1), [1, 0.5, 0], 40, 20)!;
    close([flat.x, flat.y], [10, 15], 1e-9);
  });
});

describe("color model", () => {
  it("round trips and is continuous where the curve changes", () => {
    for (let i = 0; i < 256; i++) {
      assert.equal(Math.round(255 * encodeSrgb(decodeSrgb(i / 255))), i);
    }
    assert.ok(Math.abs(encodeSrgb(0.0031308) - encodeSrgb(0.0031309)) < 1e-5);
  });
  it("tells one encoding from two and from none", () => {
    assert.deepEqual(toScreen([0.5, 0.5, 0.5]), [188, 188, 188]);
    const twice = Math.round(255 * encodeSrgb(encodeSrgb(0.5)));
    assert.ok(twice - 188 > 20);
  });
  it("keeps tone curves rising and inside the display range", () => {
    for (const how of ["reinhard", "aces-filmic"] as const) {
      let last = -1;
      for (let v = 0; v < 20; v += 0.1) {
        const [r] = toneMap([v, v, v], how, 1);
        assert.ok(r >= last && r >= 0 && r <= 1, `${how} at ${v}`);
        last = r;
      }
    }
  });
});

describe("scenes", () => {
  it("keep every mark in view and clear of the others", () => {
    const poses = [
      transformsPose(160, 120),
      ...[0, 15, 45].map((frame) => motionPose(160, 120, frame)),
    ];
    for (const { landmarks } of poses) {
      landmarks.forEach((a, i) => {
        assert.ok(a.x > 3 && a.x < 157 && a.y > 3 && a.y < 117, a.name);
        for (const b of landmarks.slice(i + 1)) {
          assert.ok(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) >= 6, `${a.name} ${b.name}`);
        }
      });
    }
  });
  it("produce valid manifests", () => {
    for (const name of ["transforms", "swatches", "motion", "lifecycle"] as const) {
      assert.doesNotThrow(() => validateManifest(sceneManifest(name)));
    }
  });
  it("refuse a fault edit that changes nothing", () => {
    assert.throws(
      () => sceneFiles("motion", [{ file: "scene.js", find: "not there", replace: "" }]),
      /exactly once/,
    );
  });
});
