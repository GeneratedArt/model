import assert from "node:assert/strict";
import { test } from "node:test";
import { popplerPages } from "../src/poppler.ts";

test("strict PDF text output keeps blank pages so following citations retain their page numbers", () => {
  const separator = String.fromCharCode(12);
  assert.deepEqual(popplerPages(Buffer.from(["first", "", "third", ""].join(separator))), [
    "first",
    "",
    "third",
  ]);
  for (const invalid of [Buffer.from("incomplete"), Buffer.from([255, 12]), Buffer.alloc(501, 12)])
    assert.throws(() => popplerPages(invalid), /unexpected_response/u);
});
