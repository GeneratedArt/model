import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { evaluate, KillSwitch, MemoryNonceStore, ReceiptLog, verifyChain } from "../src/index.ts";
import { approve, context, D, loaded, NOW, ownerKeys, request } from "./helpers.ts";

test("denial receipts never contain caller-controlled text", () => {
  const marker = "SYNTHETIC-SENSITIVE-MARKER";
  const log = new ReceiptLog(loaded);
  const hostile: unknown[] = [
    { ...request("repo.read", "model-repo"), tool: marker },
    { ...request("repo.read", "model-repo"), operation: marker },
    request("repo.read", "model-repo", { id: marker, path: `${marker}/x`, project: marker }),
    request("repo.read", marker, { classification: marker }),
    { [marker]: marker },
    marker,
    null,
  ];
  for (const r of hostile) {
    const ctx = context("repository-qa", { project: marker, subject: marker });
    log.append(r, ctx, evaluate(loaded, r, ctx));
  }
  const ctx = context(marker, { resourceClassification: marker });
  log.append(hostile[0], ctx, evaluate(loaded, hostile[0], ctx));
  assert.equal(log.receipts.length, 8);
  assert.ok(log.receipts.every((r) => r.effect === "deny"));
  assert.ok(!JSON.stringify(log.receipts).includes(marker));
});

test("T13 edits, reordering, removal and truncation are detected", () => {
  const log = new ReceiptLog(loaded);
  for (let i = 0; i < 4; i++) {
    const r = request("repo.read", "model-repo", { id: `item-${i}` });
    log.append(r, context("repository-qa"), evaluate(loaded, r, context("repository-qa")));
  }
  const anchor = { head: log.head, count: 4 };
  const all = [...log.receipts];
  assert.ok(verifyChain(all, anchor).ok);
  assert.match(
    verifyChain(all.with(1, { ...all[1]!, effect: "deny" }), anchor).problem!,
    /content changed at 1/,
  );
  assert.match(
    verifyChain([all[0]!, all[2]!, all[1]!, all[3]!], anchor).problem!,
    /sequence break/,
  );
  assert.match(verifyChain(all.toSpliced(1, 1), anchor).problem!, /sequence break/);
  assert.match(verifyChain(all.slice(0, 3), anchor).problem!, /external anchor/);
});

test("kill switch fails closed and only a signed approval for this halt releases it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gart-switch-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "switch.json");
  const sw = new KillSwitch(file);
  assert.equal(sw.halted, true, "missing state is halted");
  writeFileSync(file, "{not json");
  assert.equal(sw.halted, true);
  writeFileSync(
    file,
    JSON.stringify({ schema: "generatedart.killswitch/v2", haltId: "a".repeat(32), extra: 1 }),
  );
  assert.equal(sw.halted, true, "unknown property is halted");

  sw.halt();
  const opts = {
    project: "generatedart-model",
    policyDigest: loaded.digest,
    haltedBy: "monitor",
    now: NOW,
    keys: ownerKeys,
    revoked: new Set<string>(),
    nonces: new MemoryNonceStore(),
  };
  const sign = () =>
    approve({
      tool: "runtime.release",
      author: "monitor",
      subjectDigest: sw.releaseSubject() ?? "",
    });
  assert.equal(sw.release(undefined, opts), "APPROVAL_MISSING");
  // Signed for this halt and unused, then the record is damaged and halted again.
  const early = sign();
  writeFileSync(file, "{not json");
  assert.equal(sw.releaseSubject(), null);
  assert.equal(sw.release(early, opts), "NO_HALT_RECORD");
  sw.halt();
  assert.equal(sw.release(early, opts), "APPROVAL_WRONG_SUBJECT");
  const first = sign();
  sw.halt();
  assert.equal(
    sw.release(first, opts),
    "APPROVAL_WRONG_SUBJECT",
    "an approval for an earlier halt does not carry over",
  );
  assert.equal(sw.halted, true);
  assert.equal(sw.release(sign(), opts), null);
  assert.equal(sw.halted, false);
  sw.halt();
  assert.equal(sw.halted, true);
  // Another process halts after the approval was checked and before the release is written.
  const nonces = {
    consume: () => {
      new KillSwitch(file).halt();
      return true;
    },
  };
  assert.equal(sw.release(sign(), { ...opts, nonces }), "HALTED_AGAIN");
  assert.equal(sw.halted, true);
});

test("a hostile request or a lost clock still leaves a receipt", () => {
  const log = new ReceiptLog(loaded);
  const id = JSON.parse('{"toString":0,"valueOf":0}') as string;
  for (const [r, ctx] of [
    [request("repo.read", "model-repo", { id, path: id }), context("repository-qa")],
    [request("repo.read", "model-repo"), context("repository-qa", { now: NaN })],
    [
      request("repo.read", "model-repo", { id: "\ud800", path: "a/\ud800.ts" }),
      context("repository-qa"),
    ],
  ] as const) {
    const receipt = log.append(r, ctx, evaluate(loaded, r, ctx));
    assert.equal(receipt.effect, "deny");
  }
  assert.equal(log.receipts[1]?.at, null);
  (log.receipts as unknown[]).length = 0;
  assert.equal(log.receipts.length, 3, "a caller cannot empty the log");
});

test("an error inside the engine is a denial that can be recorded", () => {
  const nonces = {
    consume: () => {
      throw new Error("synthetic");
    },
  };
  const r = request("patch.promote", "patch", { digest: D("a") });
  const ctx = context("programme-owner", {
    observedDigest: D("a"),
    subjectAuthor: "typescript-engineer-agent",
    review: { reviewer: "reviewer-1", digest: D("a"), verdict: "approved" },
    approval: approve(),
    approvalKeys: ownerKeys,
    revokedApprovals: new Set(),
    nonces,
  });
  const decision = evaluate(loaded, r, ctx);
  assert.deepEqual([decision.effect, decision.reason], ["deny", "INTERNAL_ERROR"]);
  assert.equal(new ReceiptLog(loaded).append(r, ctx, decision).reason, "INTERNAL_ERROR");
});

test("a halt that cannot be written still stops the system", () => {
  const dir = mkdtempSync(join(tmpdir(), "gart-switch-"));
  try {
    // The name leaves room for `.released` and not for the temporary file.
    const file = join(dir, "s".repeat(240));
    const mark = JSON.stringify({ schema: "generatedart.killswitch/v2", haltId: "a".repeat(32) });
    writeFileSync(file, mark);
    writeFileSync(`${file}.released`, mark);
    const sw = new KillSwitch(file);
    assert.equal(sw.halted, false);
    assert.throws(() => {
      sw.halt();
    });
    assert.equal(sw.halted, true);
    assert.equal(sw.releaseSubject(), null, "a restart needs a new halt first");
    assert.deepEqual(readdirSync(dir), []);

    // Neither the record nor the files can be changed.
    const parent = join(dir, "d");
    mkdirSync(parent);
    const stuck = join(parent, "switch");
    writeFileSync(stuck, mark);
    writeFileSync(`${stuck}.released`, mark);
    const held = new KillSwitch(stuck);
    assert.equal(held.halted, false);
    renameSync(parent, `${parent}.gone`);
    // Its parent is now a file, so every write and every removal fails.
    writeFileSync(parent, "");
    assert.throws(() => {
      held.halt();
    });
    rmSync(parent);
    renameSync(`${parent}.gone`, parent);
    assert.equal(new KillSwitch(stuck).halted, false, "another process does not see it");
    assert.equal(held.halted, true);
    assert.equal(held.releaseSubject(), null);
    assert.equal(held.release(null, {} as never), "NO_HALT_RECORD");
    held.halt();
    assert.equal(new KillSwitch(stuck).halted, true, "the next halt reaches the disk");
    assert.notEqual(held.releaseSubject(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
