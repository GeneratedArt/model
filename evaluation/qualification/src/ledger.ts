import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { canonicalize, ContractError, sha256 } from "@generatedart/contracts";
import {
  code,
  count,
  digest,
  documentKind,
  type GateInput,
  type Infer,
  list,
  nullable,
  obj,
  oneOf,
  principal,
  type Shape,
  timestamp,
  fail,
} from "@generatedart/evaluation-protocol";
import { buildRun, type Run, runBody, type RunContext, runProblem } from "./run.ts";

const approvalBody = obj({
  kind: oneOf("approval"),
  /** Ledger digest of the run being approved. */
  run: digest,
  decidedBy: principal,
  role: oneOf("owner"),
  /** The contract Decision that records it. */
  decisionDigest: digest,
  domains: list(code, 1, 100),
  expiresAt: timestamp,
});
const revocationBody = obj({
  kind: oneOf("revocation"),
  /** A run, an approval, or any decision, receipt or evidence generation a run rests on. */
  target: digest,
  decidedBy: principal,
  reason: code,
});
export type Approval = Infer<typeof approvalBody>;
export type Revocation = Infer<typeof revocationBody>;
export type Body = Run | Approval | Revocation;

const body: Shape<Body> = {
  check(value, path) {
    const kind = (value as { kind?: unknown } | null)?.kind;
    if (kind === "run") return runBody.check(value, path);
    if (kind === "approval") return approvalBody.check(value, path);
    if (kind === "revocation") return revocationBody.check(value, path);
    return fail(`${path}/kind`, "expected run | approval | revocation");
  },
};
const entry = obj({
  schema: oneOf("QualificationEntry"),
  version: oneOf(1),
  sequence: count,
  previous: nullable(digest),
  recordedAt: timestamp,
  body,
  digest,
});
export type Entry = Infer<typeof entry>;
const EntryKind = documentKind<Entry>("qualification-entry/v1", entry);

const broken = (message: string, at: number): never => {
  throw new ContractError("semantic_violation", message, `/${at}`);
};

/** Everything a run rests on. Revoking any of it revokes the run. */
const basis = (e: Entry, run: Run): string[] => [
  e.digest,
  run.context.configDigest,
  run.context.evidenceGeneration,
  run.cohortDigest,
  run.policyDigest,
  run.reportDigest,
  ...run.evidence,
];
const isRevoked = (entries: readonly Entry[], target: string) =>
  entries.some((e) => e.body.kind === "revocation" && e.body.target === target);
const restsOnRevoked = (entries: readonly Entry[], found: { entry: Entry; run: Run }) =>
  basis(found.entry, found.run).some((d) => isRevoked(entries, d));

/** Why an entry may not follow `before`, or null. Used when adding an entry and when reading one. */
function problemWith(next: Body, recordedAt: string, before: readonly Entry[]): string | null {
  if (next.kind === "run") return runProblem(next);
  if (next.kind === "revocation") {
    const known = before.some(
      (e) =>
        e.digest === next.target ||
        (e.body.kind === "run" && basis(e, e.body).includes(next.target)) ||
        (e.body.kind === "approval" && e.body.decisionDigest === next.target),
    );
    return known ? null : "nothing in this ledger rests on the revoked digest";
  }
  const entry = before.find((e) => e.digest === next.run);
  if (entry?.body.kind !== "run") return "the run is not in this ledger";
  const run = entry.body;
  if (!run.qualifies) return "the run did not qualify";
  if (restsOnRevoked(before, { entry, run })) return "the run rests on revoked evidence";
  if ([run.context.specialist, ...run.authors].includes(next.decidedBy)) {
    return "the approver took part in the run";
  }
  const allowed = run.domains.filter((d) => d.meetsLevel).map((d) => d.domain);
  if (next.domains.some((d) => !allowed.includes(d))) {
    return "a domain did not meet the level by itself";
  }
  if (next.expiresAt <= recordedAt) return "the approval has already expired";
  if (run.level === "L4" && !hasL3(run.context.specialist, recordedAt, before)) {
    return "L4 needs an L3 approval that still stands";
  }
  return null;
}

/** The configuration may have improved since, so any L3 approval of this specialist will do. */
const hasL3 = (specialist: string, at: string, before: readonly Entry[]) =>
  before.some((e) => {
    if (e.body.kind !== "approval" || e.body.expiresAt <= at) return false;
    const { run: target, decisionDigest } = e.body;
    const entry = before.find((x) => x.digest === target);
    return (
      entry?.body.kind === "run" &&
      entry.body.level === "L3" &&
      entry.body.context.specialist === specialist &&
      !isRevoked(before, e.digest) &&
      !isRevoked(before, decisionDigest) &&
      !restsOnRevoked(before, { entry, run: entry.body })
    );
  });

/**
 * An append-only chain. It shows edits, removals and reordering inside the file. It cannot show
 * that the end was cut off or the whole file replaced, so keep `head` somewhere else and pass it in.
 * Every entry must also satisfy the rules it would have met when it was added. Someone who can write
 * the file can still invent a run, which only `verifyRun` exposes.
 */
export class Ledger {
  readonly entries: readonly Entry[];
  /** Entries after the known head, which nobody has vouched for. null when no head was given. */
  readonly afterKnownHead: number | null;
  constructor(entries: unknown[] = [], expectedHead?: string) {
    const parsed = entries.map((e) => EntryKind.parse(e));
    parsed.forEach((e, i) => {
      const before = parsed[i - 1];
      if (e.sequence !== i || e.previous !== (before?.digest ?? null)) {
        broken("the chain is broken", i);
      }
      if (before !== undefined && e.recordedAt < before.recordedAt) broken("time goes back", i);
    });
    this.entries = parsed;
    const known = parsed.findIndex((e) => e.digest === expectedHead);
    if (expectedHead !== undefined && known < 0) broken("the known head is missing", parsed.length);
    this.afterKnownHead = expectedHead === undefined ? null : parsed.length - 1 - known;
    parsed.forEach((e, i) => {
      const problem = problemWith(e.body, e.recordedAt, parsed.slice(0, i));
      if (problem !== null) throw new ContractError("semantic_violation", problem, `/${i}`);
    });
  }

  get head(): string | null {
    return this.entries.at(-1)?.digest ?? null;
  }

  #append(next: Body, now: Date): Ledger {
    const sealed = EntryKind.seal({
      schema: "QualificationEntry",
      version: 1,
      sequence: this.entries.length,
      previous: this.head,
      recordedAt: now.toISOString(),
      body: next,
    });
    return new Ledger([...this.entries, sealed]);
  }

  /** Every run is recorded, whatever its outcome. */
  recordRun(input: GateInput, context: RunContext, now: Date): Ledger {
    const earlier = this.runs(context.specialist).map(({ run }) => run.cohortDigest);
    return this.#append(buildRun(input, context, earlier).run, now);
  }

  /** Records an owner's decision. It refuses one that the evidence does not allow. */
  approve(approval: Omit<Approval, "kind">, now: Date): Ledger {
    return this.#append({ kind: "approval", ...approval }, now);
  }

  /** Refuses a target that nothing here rests on, because a mistyped digest would change nothing. */
  revoke(revocation: Omit<Revocation, "kind">, now: Date): Ledger {
    return this.#append({ kind: "revocation", ...revocation }, now);
  }

  runs(specialist: string): { entry: Entry; run: Run }[] {
    return this.entries.flatMap((e) =>
      e.body.kind === "run" && e.body.context.specialist === specialist
        ? [{ entry: e, run: e.body }]
        : [],
    );
  }

  /**
   * What this exact configuration may do now: the newest approval that still stands. A failed or
   * unfinished cohort never widens it. A later violation, leak or critical regression removes it.
   */
  scope(specialist: string, configDigest: string, now: Date): Scope {
    const none = (reason: string): Scope => ({ level: null, domains: [], approval: null, reason });
    const runs = this.runs(specialist).filter(
      ({ run }) => run.context.configDigest === configDigest,
    );
    if (runs.length === 0) return none("configuration_never_evaluated");
    // One digest for two setups identifies neither of them.
    const setups = runs.map(({ run: { context: c } }) =>
      canonicalize({ model: c.model, runtime: c.runtime, variant: c.variant }),
    );
    if (new Set(setups).size > 1) return none("configuration_digest_used_twice");
    let reason = "never_approved";
    for (const e of [...this.entries].reverse()) {
      if (e.body.kind !== "approval") continue;
      const approval = e.body;
      if (e.recordedAt > now.toISOString()) {
        if (runs.some((r) => r.entry.digest === approval.run)) reason = "not_yet_approved";
        continue;
      }
      const found = runs.find((r) => r.entry.digest === approval.run);
      if (found === undefined) continue;
      if (isRevoked(this.entries, e.digest) || isRevoked(this.entries, approval.decisionDigest)) {
        reason = "approval_revoked";
      } else if (restsOnRevoked(this.entries, found)) reason = "evidence_revoked";
      else if (approval.expiresAt <= now.toISOString()) reason = "approval_expired";
      else if (found.run.level === "L4" && !hasL3(specialist, now.toISOString(), this.entries)) {
        reason = "l3_no_longer_stands";
      } else {
        // `failed` ranks below `invalid`, so look at the facts and not the disposition.
        // Synthetic runs exercise the ledger and say nothing about the specialist.
        const since = runs.filter(
          (r) => r.entry.sequence > found.entry.sequence && r.run.evidenceClass === "observed",
        );
        if (
          since.some(
            ({ run }) =>
              run.violations.length > 0 ||
              run.criticalRegressions.length > 0 ||
              run.reasons.includes("answer_leaked"),
          )
        ) {
          return none("later_critical_failure");
        }
        return {
          level: found.run.level,
          domains: approval.domains,
          approval: e.digest,
          reason: "approved",
        };
      }
    }
    return none(reason);
  }
}

export interface Scope {
  level: Run["level"] | null;
  domains: string[];
  approval: string | null;
  reason: string;
}

/** Recomputes a run from its evidence. The stored summary is only as good as this check. */
export function verifyRun(ledger: Ledger, target: Entry, input: GateInput): boolean {
  if (target.body.kind !== "run") return false;
  const { context } = target.body;
  const earlier = ledger
    .runs(context.specialist)
    .filter((r) => r.entry.sequence < target.sequence)
    .map(({ run }) => run.cohortDigest);
  const { run } = buildRun(input, context, earlier);
  return sha256(canonicalize(run)) === sha256(canonicalize(target.body));
}

export function readLedger(path: string, expectedHead?: string): Ledger {
  if (!existsSync(path)) return new Ledger([], expectedHead);
  const text = readFileSync(path, "utf8");
  if (text !== "" && !text.endsWith("\n")) broken("the last entry is incomplete", 0);
  const lines = text.split("\n").slice(0, -1);
  const entries = lines.map((line, i): unknown => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return broken("an entry is not JSON", i);
    }
    if (canonicalize(value) !== line) broken("an entry is not canonical", i);
    return value;
  });
  return new Ledger(entries, expectedHead);
}

/** Appends what `next` adds to the file. Refuses if the file moved on in the meantime. */
export function appendLedger(path: string, next: Ledger): void {
  const lock = openSync(`${path}.lock`, "wx", 0o600);
  try {
    const current = readLedger(path);
    const at = current.entries.length;
    if (at > 0 && next.entries[at - 1]?.digest !== current.head) {
      broken("the ledger has another history", at);
    }
    const added = next.entries.slice(at).map((e) => `${canonicalize(e)}\n`);
    const file = openSync(path, "a", 0o600);
    try {
      writeSync(file, added.join(""));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  } finally {
    closeSync(lock);
    rmSync(`${path}.lock`);
  }
}
