import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { type RecordOf, sealRecord } from "@generatedart/contracts";
import {
  disposePatch,
  type GateInput,
  importDirectory,
  localExecutor,
  type Verification,
  verifyPatch,
  type VerifyInput,
} from "../src/index.ts";

export const FIXTURE = fileURLToPath(new URL("../fixtures/tasks/pick-index", import.meta.url));
export const GOOD_PATCH = readFileSync(join(FIXTURE, "fix.patch"));
export const task = JSON.parse(readFileSync(join(FIXTURE, "task.json"), "utf8")) as {
  expectationChangesAllowed: string[];
};
export const SOURCE = "src/palette.mjs";
export const TESTS = "test/palette.test.mjs";
export const NOW = new Date("2026-03-01T12:00:00.000Z");
export const LATER = new Date("2026-03-02T00:00:00.000Z");

export let scratch = "";
export let repository = "";
export let revision = "";
export let good: Verification;
let copies = 0;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), "gart-review-test-"));
  repository = join(scratch, "repo");
  revision = importDirectory(join(FIXTURE, "base"), repository);
  good = await verify(GOOD_PATCH);
});
after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

export function verify(
  patch: Uint8Array,
  change: Partial<VerifyInput> = {},
): Promise<Verification> {
  return verifyPatch({
    repository,
    subject: { repositoryId: 1, repository: "synthetic/pick-index", revision },
    patch,
    task,
    oracleDirectory: join(FIXTURE, "oracle"),
    author: "writer-1",
    verifier: "verifier-1",
    executor: localExecutor,
    evidenceClass: "synthetic",
    project: "synthetic",
    now: () => NOW,
    ...change,
  });
}

/** The good patch plus further edits, as one patch from the base. */
export function patchWith(edit: (dir: string) => void, from: "good" | "base" = "good"): Uint8Array {
  const dir = join(scratch, `edit-${(copies += 1)}`);
  cpSync(repository, dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  if (from === "good") execFileSync("git", ["apply", "-"], { cwd: dir, input: GOOD_PATCH });
  edit(dir);
  git("add", "--all");
  return git("diff", "--cached", "--binary", "HEAD");
}
export function swap(dir: string, path: string, find: string, replace: string): void {
  const text = readFileSync(join(dir, path), "utf8");
  assert.ok(text.includes(find), `fixture lost: ${find}`);
  writeFileSync(join(dir, path), text.replace(find, replace));
}
export const outcome = (v: Verification, id: string) =>
  v.packet.checks.find((c) => c.id === id)?.outcome;

export type Decision = RecordOf<"Decision">;
export function decide(v: Verification, change: Partial<Omit<Decision, "digest">> = {}): Decision {
  return sealRecord<"Decision">({
    schema: "Decision",
    schemaVersion: 1,
    id: "dec_review-1",
    project: "synthetic",
    classification: "internal",
    policyVersion: "review-1",
    createdAt: "2026-03-01T13:00:00.000Z",
    provenance: {
      producer: "reviewer-2",
      method: "human",
      evidenceClass: "synthetic",
      derivedFrom: [],
    },
    subject: v.packet.subject,
    kind: "review",
    verdict: "approve",
    target: { digest: v.packet.patch.digest, authoredBy: "writer-1" },
    decidedBy: { id: "reviewer-2", role: "verifier" },
    reasons: ["expected_behavior_confirmed", "security_reviewed"],
    evidence: [{ id: v.receipt.id, digest: v.receipt.digest }],
    expiresAt: null,
    ...change,
  });
}
export const gate = (v: Verification, decisions: Decision[], change: Partial<GateInput> = {}) =>
  disposePatch({
    packet: v.packet,
    receipt: v.receipt,
    currentPatch: GOOD_PATCH,
    currentBase: revision,
    decisions,
    contributors: [],
    now: LATER,
    ...change,
  });
