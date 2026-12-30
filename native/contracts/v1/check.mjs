import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decode } from "./frames.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/frames.json", import.meta.url), "utf8"),
);
assert.ok(vectors.length > 0, "missing native contract vectors");
for (const { name, valid, wire } of vectors) {
  test(name, () => {
    const read = () => decode(Buffer.from(wire.replace("<oversize>", "a".repeat(65_536))));
    if (valid) assert.doesNotThrow(read);
    else assert.throws(read);
  });
}
