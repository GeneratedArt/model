import assert from "node:assert/strict";
import { test } from "node:test";
import { HIDDEN_ID, looksSecret, sanitize } from "../../../src/mcp/registry/sanitize.ts";

// Put together here, so that the repository holds nothing that looks like a real one.
const hex = "0123456789abcdef".repeat(2);
const uuid = [hex.slice(0, 8), "0123", "4567", "89ab", hex.slice(0, 12)].join("-");
const value = "synthetic" + "Value0123456789";

test("an identifier is hidden whatever stands next to it", () => {
  for (const id of [hex, uuid, hex.toUpperCase()])
    for (const [before, after] of [
      ["", ""],
      ["acct_", ""],
      ["", "_old"],
      ["db_", "_x"],
      ["zones/", "/dns"],
      ["accounts%2F", "%2Fworkers"],
      ["name-", "-1"],
      ["x", "z"],
    ] as const)
      assert.deepEqual(sanitize({ text: before + id + after }), {
        value: { text: before + HIDDEN_ID + after },
        hidden: 1,
      });
});

test("digests, commits and opaque references stay", () => {
  for (const text of [`sha256:${hex}${hex}`, `${hex}01234567`, `ev_${hex.slice(0, 24)}`])
    assert.deepEqual(sanitize(text), { value: text, hidden: 0 });
});

test("an answer with a credential in it is withheld as a whole", () => {
  const texts = [
    `https://bucket.test/key?X-Amz-Date=1&X-Amz-Signature=${value}`,
    `https://bucket.test/key?X-Amz-Credential=${value}`,
    `https://blob.test/key?a=1&sig=${value}`,
    `{"secretAccessKey":"${value}"}`,
    JSON.stringify(`{"secretAccessKey":"${value}"}`),
    `Cookie: CF_Authorization=${value}`,
    `CF_Authorization=${value}`,
    `Set-Cookie: session=${value}; Secure`,
    `X-Auth-Key: ${value}`,
    `CF_API_TOKEN=${value}`,
    `client_secret: ${value}`,
    `Authorization: Basic ${value}`,
    `token: ${value}`,
    `pass: ${value}`,
    `{"pwd":"${value}"}`,
    `Authorization: Digest username="${value}"`,
    `Authorization: Custom ${value}`,
    `v1.0-${hex.slice(0, 24)}-${hex}${hex}`,
    `made ${"aB3_".repeat(10)} today`,
    `token=rotation-worker-${value}`,
    "gl" + `pat-${value}`,
    "AI" + `za${value}${value}`,
  ];
  for (const text of texts) {
    assert.equal(looksSecret(text), true, text);
    assert.equal(sanitize({ rows: [{ name: text }] }), null, text);
    assert.equal(sanitize({ [text]: 1 }), null, text);
  }
  assert.equal(sanitize({ secretAccessKey: value }), null);
});

test("plain words about credentials are not credentials", () => {
  for (const text of [
    "The token has expired.",
    "Uses a secret binding named SIGNING.",
    "max_tokens: 100000000",
    "The signature is valid and the cookie policy is strict.",
    "authorization: required",
    "Authorization: managed centrally by the owner",
    "pass: required",
    "bypass: 2026-01-01T00:00:00Z",
    "0123456789abcdef0123456789abcdef01234567",
    `ref_${"aB3_".repeat(10)}`,
    "Access keys: 3",
    "Token: rotation-worker",
    '{"token":"rotation-worker"}',
  ])
    assert.equal(looksSecret(text), false, text);
});
