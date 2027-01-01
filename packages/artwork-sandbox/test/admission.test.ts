import assert from "node:assert/strict";
import { test } from "node:test";
import { digestOf, sha256 } from "@generatedart/security-policy";
import { makeZip } from "../../ci-receipts/test/helpers.ts";
import {
  admit,
  AdmissionRegister,
  ARTWORK_LIMITS,
  bundleDigest,
  loadLibraries,
  type AdmissionRequest,
  type Library,
} from "../src/index.ts";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const HTML = '<!doctype html><title>t</title><script src="./main.js"></script>';
const GOOD: Record<string, string | Buffer> = {
  "index.html": HTML,
  "main.js": "document.body.append('hi');",
};
const RIGHTS = {
  recordDigest: sha256("synthetic rights record"),
  purpose: "isolated-preview",
  expiresAt: NOW + 1000,
  revoked: false,
};

function submit(
  files: Record<string, string | Buffer> = GOOD,
  over: Partial<AdmissionRequest> = {},
  libraries: Library[] = [],
  register = new AdmissionRegister(),
) {
  const archive = makeZip(Object.entries(files).map(([name, data]) => ({ name, data })));
  const request: AdmissionRequest = {
    expectedDigest: sha256(archive),
    assets: Object.entries(files).map(([path, data]) => ({
      path,
      digest: sha256(data),
      role: path === "index.html" ? "entry" : path.startsWith("vendor/") ? "dependency" : "asset",
    })),
    rights: RIGHTS,
    ...over,
  };
  return register.admit(archive, request, { now: NOW, libraries });
}
const codes = (a: ReturnType<typeof admit>) => a.receipt.findings.map((f) => f.code);

test("a declared, self-contained bundle is admitted for isolated preview only", () => {
  const a = submit();
  assert.equal(a.receipt.state, "preview");
  assert.deepEqual(codes(a), []);
  assert.ok(a.files);
});

test("only the register's own receipt covers exact bytes, and only while the rights last", () => {
  const register = new AdmissionRegister();
  const { receipt, files } = submit(GOOD, {}, [], register);
  assert.ok(files);
  const covers = (
    digest: string,
    bytes = files,
    rights: typeof RIGHTS | null = RIGHTS,
    now = NOW,
  ) => register.covers(digest, bytes, rights, now);
  assert.equal(covers(receipt.digest), true);
  assert.equal(covers(receipt.digest, new Map(files).set("main.js", Buffer.from("x"))), false);

  // Withdrawn, expired, replaced or repurposed since the intake.
  assert.equal(covers(receipt.digest, files, null), false);
  assert.equal(covers(receipt.digest, files, { ...RIGHTS, revoked: true }), false);
  assert.equal(covers(receipt.digest, files, { ...RIGHTS, purpose: "training" }), false);
  assert.equal(covers(receipt.digest, files, { ...RIGHTS, recordDigest: sha256("x") }), false);
  assert.equal(covers(receipt.digest, files, RIGHTS, RIGHTS.expiresAt), false);
  assert.equal(covers(receipt.digest, files, RIGHTS, NaN), false);

  const held = submit({ ...GOOD, "main.js": "fetch('x')" }, {}, [], register);
  assert.deepEqual([held.receipt.state, held.files], ["quarantined", null]);
  const bytes = new Map(files).set("main.js", Buffer.from("fetch('x')"));
  assert.equal(held.receipt.bundleDigest, bundleDigest(bytes));
  assert.equal(covers(held.receipt.digest, bytes), false, "quarantine is not admission");
  // A consistent forgery: state changed, findings cleared, digest recomputed.
  const body: Partial<typeof held.receipt> = { ...held.receipt, state: "preview", findings: [] };
  delete body.digest;
  assert.equal(covers(digestOf(body), bytes), false);
  // Editing the caller's copy does not reach the register.
  (held.receipt as { state: string }).state = "preview";
  assert.equal(covers(held.receipt.digest, bytes), false);
});

test("wrong bytes, a missing entry or a damaged archive are rejected", () => {
  const wrong = submit(GOOD, { expectedDigest: sha256("other") });
  assert.deepEqual([wrong.receipt.state, codes(wrong)], ["rejected", ["DIGEST_MISMATCH"]]);
  assert.ok(codes(submit({ "main.js": "1" })).includes("ENTRY_MISSING"));
  const junk = Buffer.alloc(64, 1);
  const damaged = admit(
    junk,
    { expectedDigest: sha256(junk), assets: [], rights: RIGHTS },
    { now: NOW, libraries: [] },
  );
  assert.deepEqual(codes(damaged), ["ARCHIVE_INVALID"]);
});

test("archive limits hold for size, count and unsafe paths", () => {
  const many = Object.fromEntries(
    Array.from({ length: ARTWORK_LIMITS.maxEntries + 1 }, (_, i) => [`a${i}.txt`, "x"]),
  );
  assert.deepEqual(codes(submit(many, { assets: [] })), ["ARCHIVE_INVALID"]);
  assert.deepEqual(codes(submit({ ...GOOD, "../x.js": "1" })), ["ARCHIVE_INVALID"]);
  assert.deepEqual(codes(submit({ ...GOOD, "z.txt": Buffer.alloc(9 << 20) })), ["ARCHIVE_INVALID"]);
});

test("the asset map must match the bundle in both directions", () => {
  const entry = { path: "index.html", digest: sha256(HTML), role: "entry" as const };
  const main = { path: "main.js", digest: sha256("other"), role: "asset" as const };
  const assets = (list: AdmissionRequest["assets"]) => codes(submit(GOOD, { assets: list }));
  assert.deepEqual(assets([entry]), ["ASSET_UNDECLARED"]);
  assert.deepEqual(assets([entry, main]), ["ASSET_DIGEST_MISMATCH"]);
  const right = { ...main, digest: sha256("document.body.append('hi');") };
  assert.deepEqual(assets([entry, right, { ...main, path: "gone.png" }]), ["ASSET_MISSING"]);
  assert.deepEqual(assets([entry, right, right]), ["ASSET_MISSING"]);
});

test("rights are required for this exact purpose and can be withdrawn", () => {
  const rights = (over: object | null) => {
    const a = submit(GOOD, { rights: over && { ...RIGHTS, ...over } });
    return [a.receipt.state, ...codes(a)];
  };
  assert.deepEqual(rights(null), ["quarantined", "RIGHTS_MISSING"]);
  assert.deepEqual(rights({ recordDigest: "none" }), ["quarantined", "RIGHTS_MISSING"]);
  assert.deepEqual(rights({ expiresAt: NOW }), ["quarantined", "RIGHTS_EXPIRED"]);
  assert.deepEqual(rights({ expiresAt: NaN }), ["quarantined", "RIGHTS_EXPIRED"]);
  assert.deepEqual(rights({ revoked: true }), ["rejected", "RIGHTS_REVOKED"]);
  assert.deepEqual(rights({ revoked: undefined }), ["rejected", "RIGHTS_REVOKED"]);
  assert.deepEqual(rights({ purpose: "training" }), ["rejected", "RIGHTS_PURPOSE"]);
});

test("a library is accepted by reviewed bytes, never by its name", () => {
  const files = { ...GOOD, "vendor/p5.min.js": "fetch('x')" };
  const library = {
    name: "p5",
    version: "1",
    digest: sha256("fetch('x')"),
    reviewDigest: sha256("review"),
  };
  assert.deepEqual(codes(submit(files)), ["DEPENDENCY_NOT_REVIEWED", "FORBIDDEN_API"]);
  assert.deepEqual(codes(submit(files, {}, [library])), []);
  const swapped = submit({ ...files, "vendor/p5.min.js": "fetch('y')" }, {}, [library]);
  assert.ok(codes(swapped).includes("DEPENDENCY_NOT_REVIEWED"));
  assert.deepEqual(loadLibraries(), [], "no library has been reviewed yet");
});

test("content that needs a decision is quarantined with a reason", () => {
  const cases: [Record<string, string | Buffer>, string][] = [
    [{ "x.svg": "<svg/>" }, "FILE_TYPE_UNKNOWN"],
    [{ "x.wasm": "\0asm" }, "FILE_TYPE_UNKNOWN"],
    [{ "x.constructor": "x" }, "FILE_TYPE_UNKNOWN"],
    [{ "x.png": "not an image" }, "CONTENT_TYPE_MISMATCH"],
    [{ "x.js": Buffer.from([0xff, 0xfe]) }, "NOT_TEXT"],
    [{ "x.css": "a{background:url(//cdn.example/x)}" }, "REMOTE_REFERENCE"],
    [{ "index.html": `${HTML}<script>1</script>` }, "INLINE_SCRIPT"],
    [{ "index.html": `${HTML}<img onerror = "x">` }, "INLINE_SCRIPT"],
    [{ "index.html": `${HTML}<base href="/">` }, "EMBEDDED_CONTEXT"],
    [{ "x.js": "new Worker('a.js')" }, "FORBIDDEN_API"],
    [{ "x.js": "navigator.serviceWorker" }, "FORBIDDEN_API"],
    [{ "x.js": "import('./y.js')" }, "FORBIDDEN_API"],
  ];
  for (const [extra, code] of cases) {
    const a = submit({ ...GOOD, ...extra });
    assert.deepEqual([a.receipt.state, codes(a)], ["quarantined", [code]], code);
  }
});

test("receipts carry no name or text from the bundle", () => {
  const a = submit({ ...GOOD, "secret-title.js": "fetch('private words')" });
  assert.doesNotMatch(JSON.stringify(a.receipt), /secret-title|private words/);
});

test("oversized or unrecognized admission metadata fails before archive inspection", () => {
  const archive = Buffer.from("synthetic archive");
  const valid = { expectedDigest: sha256(archive), assets: [], rights: RIGHTS };
  const path = "private-marker.txt";
  const asset = { path, digest: sha256("asset"), role: "asset" } as const;
  const requests = [
    { ...valid, assets: Array(ARTWORK_LIMITS.maxEntries + 1).fill(asset) },
    { ...valid, metadata: path },
    { ...valid, assets: [{ ...asset, role: "executable" as "asset" }] },
  ];
  for (const request of requests) {
    const result = admit(archive, request, { now: NOW, libraries: [] });
    assert.deepEqual(codes(result), ["REQUEST_INVALID"]);
    assert.equal(result.receipt.files, 0);
    assert.equal(result.files, null);
    assert.doesNotMatch(JSON.stringify(result.receipt), /private-marker/);
  }
  assert.deepEqual(codes(admit(archive, valid, { now: NaN, libraries: [] })), ["REQUEST_INVALID"]);
});

test("reviewed dependency bytes still undergo the HTML entry scan", () => {
  const entry = "<!doctype html><script>1</script>";
  const library = {
    name: "fixture",
    version: "1",
    digest: sha256(entry),
    reviewDigest: sha256("review"),
  };
  const admission = submit({ ...GOOD, "index.html": entry }, {}, [library]);
  assert.equal(admission.receipt.state, "quarantined");
  assert.deepEqual(codes(admission), ["INLINE_SCRIPT"]);
});
