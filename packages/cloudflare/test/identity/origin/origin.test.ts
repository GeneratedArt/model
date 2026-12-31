import assert from "node:assert/strict";
import { test } from "node:test";
import { MANIFEST, OperationManifest } from "../../../src/core/operations/index.ts";
import { localRead } from "../../../src/inventory/graph/index.ts";
import { ReceiptOrigins, verifyDispatch } from "../../../src/identity/origin/index.ts";

const prior = MANIFEST.get("d1.databases.get");
const old = new OperationManifest([prior]);
const next = new OperationManifest([{ ...prior, descriptor: { ...prior.descriptor, version: 2 } }]);
const identity = (manifest = old, operationVersion = 1) => ({
  schema: "activity-receipt/2" as const,
  operationId: prior.descriptor.id,
  operationVersion,
  manifestDigest: manifest.digest,
});

test("dispatch refuses wrong snapshots, descriptors, and permission-disabled operations", () => {
  const disabled = MANIFEST.list().find(
    ({ descriptor }) => descriptor.id === "workers.builds.list",
  );
  assert.ok(disabled);
  assert.equal(verifyDispatch(old, old.digest, prior.descriptor).state, "verified");
  assert.equal(verifyDispatch(next, old.digest, prior.descriptor).state, "mismatch");
  assert.equal(verifyDispatch(next, next.digest, prior.descriptor).state, "mismatch");
  assert.equal(
    verifyDispatch(old, old.digest, { ...prior.descriptor, scope: "zone" }).state,
    "mismatch",
  );
  assert.equal(
    verifyDispatch(old, old.digest, { ...prior.descriptor, id: "unknown.read" }).state,
    "unknown_operation",
  );
  assert.equal(
    verifyDispatch(MANIFEST, MANIFEST.digest, disabled.descriptor).state,
    "disabled_operation",
  );
});

test("historic origin survives rollover and keeps missing, unrelated and legacy evidence explicit", () => {
  const local = localRead("inventory.resources.list");
  let now = 0;
  const archives = new Map([
    [old.digest, old.list()],
    [next.digest, next.list()],
  ]);
  const origins = new ReceiptOrigins(
    { load: (digest) => archives.get(digest) ?? null },
    { now: () => now },
    { local: [local], ttlMs: 100 },
  );
  assert.equal(origins.verify(identity()), "verified_provider");
  assert.equal(origins.verify(identity(next, 2)), "verified_provider");
  assert.equal(origins.verify(identity(next)), "mismatch");
  assert.equal(origins.verify({ ...identity(), operationId: "d1.databases.list" }), "mismatch");
  assert.equal(origins.verify({ schema: "activity-receipt/1", operationId: local.id }), "legacy");
  assert.equal(origins.verify({ ...identity(), manifestDigest: null }), "mismatch");
  assert.equal(
    origins.verify({ ...identity(), manifestDigest: null, operationId: local.id }),
    "verified_local",
  );
  archives.delete(old.digest);
  assert.equal(origins.verify(identity()), "verified_provider");
  now = 100;
  assert.equal(origins.verify(identity()), "missing_archive");
  archives.set(old.digest, next.list());
  assert.equal(origins.verify(identity()), "mismatch");
  archives.set(old.digest, old.list());
  assert.equal(origins.verify(identity()), "verified_provider");
});

test("100 and 10,000 receipts reuse immutable archive lookups within the bounded cache", (t) => {
  for (const count of [100, 10_000]) {
    let loads = 0;
    const origins = new ReceiptOrigins(
      {
        load(digest) {
          loads++;
          return digest === old.digest ? old.list() : next.list();
        },
      },
      { now: () => 0 },
    );
    const times = Array.from({ length: count }, (_, n) => {
      const at = performance.now();
      assert.equal(
        origins.verify(n % 2 === 0 ? identity() : identity(next, 2)),
        "verified_provider",
      );
      return performance.now() - at;
    }).sort((a, b) => a - b);
    assert.equal(loads, 2);
    t.diagnostic(
      `${count} synthetic receipts, ${loads} archive reads, p95 ${times[Math.ceil(count * 0.95) - 1]?.toFixed(4)} ms, ${process.resourceUsage().maxRSS} KiB peak RSS`,
    );
  }
});
