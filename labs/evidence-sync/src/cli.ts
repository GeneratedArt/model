#!/usr/bin/env node
// Counts what replication costs in remote calls. The records are synthetic and nothing leaves
// this process.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Receipt, sealRecord, sha256 } from "@generatedart/contracts";
import { DigestStore } from "@generatedart/evidence-store";
import {
  consume,
  copyToFolder,
  hmacAuthenticator,
  publish,
  push,
  remoteBackup,
  restore,
  SimulatedRemote,
  type Source,
  type Usage,
} from "./index.ts";

const count = Number(process.argv[2] ?? 200);
if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) {
  console.error("Usage: cli.ts [records, 1 to 10000]");
  process.exit(2);
}

const NOW = "2026-01-01T00:00:00.000Z";
const dir = mkdtempSync(join(tmpdir(), "ga-sync-"));
try {
  const artifacts = new DigestStore(join(dir, "source"));
  const records = Array.from({ length: count }, (_, i): Receipt => {
    const content = Buffer.from(`synthetic artifact ${i}`);
    return sealRecord<"Receipt">({
      schema: "Receipt",
      schemaVersion: 1,
      id: `rcp_synthetic-${i}`,
      project: "synthetic",
      classification: "public",
      policyVersion: "policy-0",
      createdAt: NOW,
      provenance: {
        producer: "evidence-sync-example",
        method: "deterministic",
        evidenceClass: "synthetic",
        derivedFrom: [],
      },
      subject: { repositoryId: 1, repository: "synthetic/example", revision: "a".repeat(40) },
      task: null,
      actor: { id: "evidence-sync-example", role: "runner" },
      action: "example",
      outcome: "pass",
      reasonCode: null,
      attempt: 1,
      leaseEpoch: null,
      startedAt: NOW,
      finishedAt: NOW,
      patchDigest: null,
      checks: [],
      artifacts: [
        { name: "artifact", digest: artifacts.put(content), byteLength: content.byteLength },
      ],
    });
  });
  const source: Source = {
    records,
    artifacts,
    maxClassification: "public",
    withdrawn: new Set(),
  };
  const authenticator = hmacAuthenticator(Buffer.from(sha256("synthetic key")));
  const remote = new SimulatedRemote({
    now: () => NOW,
    access: () => ({ mayWrite: true, expiresAt: "2027-01-01T00:00:00.000Z" }),
  });
  let before: Usage = { ...remote.usage };
  const step = () => {
    const { usage } = remote;
    const used: Usage = {
      objectWrites: usage.objectWrites - before.objectWrites,
      objectReads: usage.objectReads - before.objectReads,
      rowsWritten: usage.rowsWritten - before.rowsWritten,
      queueOperations: usage.queueOperations - before.queueOperations,
    };
    before = { ...usage };
    return used;
  };
  push(source, remote);
  consume(remote);
  const head = publish(source, remote, authenticator, { trusted: null });
  const firstBackup = step();
  push(source, remote);
  consume(remote);
  publish(source, remote, authenticator, { trusted: head });
  const unchangedBackup = step();
  const options = {
    authenticator,
    trusted: head,
    revocations: { decisions: [], withdrawn: new Set<string>() },
  };
  const restored = restore(remoteBackup(remote), join(dir, "restored"), options);
  copyToFolder(source, join(dir, "folder"), authenticator, { trusted: null }, NOW);
  console.log(
    JSON.stringify(
      {
        warning: "SYNTHETIC. Calls counted in a simulation, not a provider's bill.",
        blobs: count * 2,
        remote: { firstBackup, unchangedBackup, restore: step() },
        folder: "the same checkpoint with no remote calls",
        restored: { records: restored.records, artifacts: restored.artifacts },
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(dir, { recursive: true });
}
