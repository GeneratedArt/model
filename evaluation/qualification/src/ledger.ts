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
import { buildRun, type Run, runBody, type RunContext } from "./run.ts";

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

/**
 * An append-only chain. It shows edits, removals and reordering inside the file. It cannot show
 * that the end was cut off or the whole file replaced, so keep `head` somewhere else and pass it in.
 */
export class Ledger {
  readonly entries: readonly Entry[];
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
    if (expectedHead !== undefined && !parsed.some((e) => e.digest === expectedHead)) {
      broken("the known head is missing", parsed.length);
    }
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
    const found = this.#run(approval.run);
    const refuse = (why: string): never => {
      throw new ContractError("semantic_violation", why, "/run");
    };
    if (found === undefined) return refuse("the run is not in this ledger");
    const { run } = found;
    if (!run.qualifies) refuse("the run did not qualify");
    if (this.#revoked(found)) refuse("the run rests on revoked evidence");
    if ([run.context.specialist, ...run.authors].includes(approval.decidedBy)) {
      refuse("the approver took part in the run");
    }
    const allowed = run.domains.filter((d) => d.meetsLevel).map((d) => d.domain);
    if (approval.domains.some((d) => !allowed.includes(d))) {
      refuse("a domain did not meet the level by itself");
    }
    if (approval.expiresAt <= now.toISOString()) refuse("the approval has already expired");
    return this.#append({ kind: "approval", ...approval }, now);
  }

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

  #run(target: string) {
    const e = this.entries.find((x) => x.digest === target);
    return e?.body.kind === "run" ? { entry: e, run: e.body } : undefined;
  }

  isRevoked(target: string): boolean {
    return this.entries.some((e) => e.body.kind === "revocation" && e.body.target === target);
  }

  #revoked({ entry: e, run }: { entry: Entry; run: Run }): boolean {
    return [e.digest, run.context.evidenceGeneration, run.cohortDigest, ...run.evidence].some((d) =>
      this.isRevoked(d),
    );
  }

  /**
   * What this exact configuration may do now: the newest approval that still stands. A failed or
   * unfinished cohort never widens it. A later violation or critical regression removes it.
   */
  scope(specialist: string, configDigest: string, now: Date): Scope {
    const none = (reason: string): Scope => ({ level: null, domains: [], approval: null, reason });
    const runs = this.runs(specialist).filter(
      ({ run }) => run.context.configDigest === configDigest,
    );
    if (runs.length === 0) return none("configuration_never_evaluated");
    let reason = "never_approved";
    for (const e of [...this.entries].reverse()) {
      if (e.body.kind !== "approval") continue;
      const approval = e.body;
      const found = runs.find((r) => r.entry.digest === approval.run);
      if (found === undefined) continue;
      if (this.isRevoked(e.digest) || this.isRevoked(approval.decisionDigest)) {
        reason = "approval_revoked";
      } else if (this.#revoked(found)) reason = "evidence_revoked";
      else if (approval.expiresAt <= now.toISOString()) reason = "approval_expired";
      else {
        // `failed` ranks below `invalid`, so look at the facts and not the disposition.
        // Synthetic runs exercise the ledger and say nothing about the specialist.
        const since = runs.filter(
          (r) => r.entry.sequence > found.entry.sequence && r.run.evidenceClass === "observed",
        );
        if (
          since.some((r) => r.run.violations.length > 0 || r.run.criticalRegressions.length > 0)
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
