import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { bundleDigest, validateManifest } from "@generatedart/artwork-manifest";
import { describeFiles } from "@generatedart/bench-browser";
import {
  p5Random,
  recordedManifest,
  runtimeScript,
  tokenStream,
  traceDigest,
  viewBoxTransform,
  workFiles,
  WORKS,
} from "../src/index.ts";
import type { PreserveAspectRatio } from "../src/index.ts";

const product = JSON.parse(
  readFileSync(new URL("../fixtures/product-seed-vectors.json", import.meta.url), "utf8"),
) as { vectors: { hash: string; renderer: number[]; sdk: number[] }[] };

describe("seed mapping", () => {
  it("matches what the product's renderer and SDK returned", () => {
    assert.equal(product.vectors.length, 9);
    for (const { hash, renderer, sdk } of product.vectors) {
      const next = tokenStream(hash);
      const ours = Array.from({ length: 6 }, () => next() * 2 ** 32);
      assert.deepEqual(ours, renderer, hash);
      assert.deepEqual(ours, sdk, hash);
    }
  });

  it("gives the bench runtime the same stream and fields", () => {
    for (const { hash, renderer } of product.vectors) {
      const window: {
        $ga?: { rand(): number; hash: string; width: number };
        addEventListener(): void;
      } = { addEventListener() {} };
      runInNewContext(runtimeScript(hash, 7, 9), { window });
      assert.ok(window.$ga);
      assert.deepEqual([window.$ga.hash, window.$ga.width], [hash, 7]);
      for (const value of renderer) assert.equal(window.$ga.rand() * 2 ** 32, value);
    }
  });

  it("cannot be broken out of by the hash text", () => {
    const script = runtimeScript(`0x</script><b>$&"`, 1, 1);
    assert.ok(!script.includes("</script>"));
    assert.ok(!script.includes("__HASH__"));
  });

  it("a different increment is caught", () => {
    // The same recurrence with one constant changed must not agree with any vector.
    const { hash, renderer } = product.vectors[0]!;
    const wrong = p5Random(parseInt(hash.slice(2, 10), 16));
    assert.notEqual(wrong() * 2 ** 32, renderer[0]);
  });
});

describe("viewBox transform", () => {
  const box = { x: -20, y: 0, width: 120, height: 60 };
  it("fits, fills and stretches", () => {
    const at = (aspect: PreserveAspectRatio) =>
      Object.values(viewBoxTransform(box, { width: 120, height: 120 }, aspect));
    assert.deepEqual(at("xMidYMid meet"), [1, 1, 20, 30]);
    assert.deepEqual(at("xMinYMax"), [1, 1, 20, 60]);
    assert.deepEqual(at("xMidYMid slice"), [2, 2, -20, 0]);
    assert.deepEqual(at("xMaxYMin slice"), [2, 2, -80, 0]);
    assert.deepEqual(at("none"), [1, 2, 20, 0]);
  });
  it("refuses an empty box", () => {
    assert.throws(
      () => viewBoxTransform({ ...box, width: 0 }, { width: 1, height: 1 }),
      RangeError,
    );
  });
});

describe("recorded manifests", () => {
  for (const work of WORKS) {
    it(`${work.name} is valid and describes the current files`, () => {
      const manifest = recordedManifest(work);
      assert.doesNotThrow(() => validateManifest(manifest));
      assert.equal(manifest.bundle.digest, bundleDigest(describeFiles(workFiles(work))));
      assert.equal(manifest.provenance.evidenceClass, "synthetic");
      assert.equal(manifest.reproducibility.class, work.promise.class);
    });
  }
  it("a trace digest covers order, time and place", () => {
    const trace = WORKS.find((w) => w.trace)!.trace!;
    const base = traceDigest(trace);
    assert.notEqual(traceDigest(trace.slice(1)), base);
    assert.notEqual(traceDigest([...trace].reverse()), base);
    assert.notEqual(traceDigest(trace.map((e, i) => (i ? e : { ...e, frame: 1 }))), base);
  });
});
