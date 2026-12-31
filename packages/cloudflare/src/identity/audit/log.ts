import { randomBytes, randomUUID } from "node:crypto";
import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type ActivityEvent,
  type AuditSink,
  type Clock,
  ConnectorError,
  type Context,
  CursorSealer,
  ERROR_CODES,
  fail,
  type Outcome,
  type OutcomeStatus,
  type Provenance,
  refKey,
  requireContext,
  type ResourceRef,
  succeed,
} from "../../core/contracts/index.ts";
import type { GrantRegistry } from "../grants/registry.ts";
import {
  digest,
  environment,
  instant,
  integer,
  nullable,
  object,
  oneOf,
  operationName,
  type Parsed,
  principal,
  projectKey,
  resourceRef,
  ShapeError,
  text,
} from "../grants/shape.ts";
import type { IdentityStore, Row } from "../grants/store.ts";
import type { ApprovalStore } from "../policy/approvals.ts";

const code = text(/^[a-z][a-z0-9_]{0,63}$/);
const eventId = text(/^evt_[0-9a-f-]{36}$/);
const revision = nullable(digest);
const STATUSES = ["ok", "partial", "denied", "unavailable", "failed", "unknown"] as const;

const common = {
  /** Every field is a code, an alias, a digest, a number or a time. None takes text. */
  id: eventId,
  /** Random, so that nobody can guess removed content from the digest that stays. */
  salt: text(/^[0-9a-f]{32}$/),
  at: instant,
  projectKey,
  evidenceClass: oneOf(["synthetic", "observed"]),
} as const;

const receiptFields = {
  ...common,
  kind: oneOf(["decision", "intent", "result", "reconciliation"]),
  principalId: principal,
  environment,
  requestId: text(/^[A-Za-z0-9_-]{8,64}$/),
  operationId: operationName,
  target: nullable(resourceRef),
  argumentDigest: digest,
  policyRevision: revision,
  grantRevision: revision,
  planDigest: nullable(digest),
  approvalRef: nullable(text(/^apr_[0-9a-f]{32}$/)),
  /** How many requests had been sent. */
  attempt: integer(0, 100),
  status: oneOf([...STATUSES, "pending"]),
  errorCode: nullable(oneOf(ERROR_CODES)),
  providerRequestId: nullable(text(/^[A-Za-z0-9-]{1,64}$/)),
  beforeDigest: nullable(digest),
  afterDigest: nullable(digest),
  startedAt: instant,
  finishedAt: nullable(instant),
} as const;
/**
 * From before a receipt named what defines its operation. These are read as they were written. A
 * new one comes only from closing an intent of this version, which says no more than that intent.
 */
const firstReceiptShape = object({ ...receiptFields, schema: oneOf(["activity-receipt/1"]) });
const receiptShape = object({
  ...receiptFields,
  schema: oneOf(["activity-receipt/2"]),
  operationVersion: integer(1, Number.MAX_SAFE_INTEGER),
  /** Null for an operation that no manifest has, such as a local one. */
  manifestDigest: nullable(digest),
});
export type ActivityReceipt = Parsed<typeof firstReceiptShape> | Parsed<typeof receiptShape>;

/** Says that a receipt's content was removed, and why. */
const tombstoneShape = object({
  ...common,
  schema: oneOf(["activity-tombstone/1"]),
  about: eventId,
  reason: code,
});
/** Says that the one request of an intent was signed. */
const signatureShape = object({
  ...common,
  schema: oneOf(["activity-signature/1"]),
  about: eventId,
});
/** Says that a step was never sent. From then on no intent for it is taken. */
const unsentShape = object({
  ...common,
  schema: oneOf(["activity-unsent/1"]),
  principalId: principal,
  approvalRef: text(/^apr_[0-9a-f]{32}$/),
  operationId: operationName,
  target: resourceRef,
  beforeDigest: nullable(digest),
});
const SHAPES = {
  "activity-receipt/1": firstReceiptShape,
  "activity-receipt/2": receiptShape,
  "activity-tombstone/1": tombstoneShape,
  "activity-signature/1": signatureShape,
  "activity-unsent/1": unsentShape,
} as const;
type Entry =
  | ActivityReceipt
  | Parsed<typeof tombstoneShape>
  | Parsed<typeof signatureShape>
  | Parsed<typeof unsentShape>;
const isReceipt = (entry: Entry | null): entry is ActivityReceipt =>
  entry?.schema === "activity-receipt/1" || entry?.schema === "activity-receipt/2";

export interface Checkpoint {
  readonly projectKey: string;
  readonly seq: number;
  readonly digest: string;
}

export interface ChainReport {
  readonly problems: readonly string[];
  readonly receipts: number;
  readonly withdrawn: number;
  readonly byEvidence: Readonly<Record<"synthetic" | "observed", number>>;
}

export interface ReceiptFilter {
  readonly operationId: string | null;
  readonly status: OutcomeStatus | null;
  /** Inclusive start and exclusive end. */
  readonly from: string | null;
  readonly to: string | null;
}
const filterShape = object({
  operationId: nullable(operationName),
  status: nullable(oneOf(STATUSES)),
  from: nullable(instant),
  to: nullable(instant),
});

type Origin = Pick<Parsed<typeof receiptShape>, "operationVersion" | "manifestDigest">;
/**
 * What a caller may see. The salt would make removed content easier to guess. A receipt of
 * version 1 does not say what defines its operation. That is `unknown`, and not null, which means
 * that no manifest has the operation.
 */
export type ReceiptView = Omit<Parsed<typeof receiptShape>, "salt" | "schema" | keyof Origin> & {
  readonly [K in keyof Origin]: Origin[K] | "unknown";
};

/** A change that was started and has no known result. */
export interface OpenChange {
  readonly id: string;
  readonly requestId: string;
  readonly approvalRef: string;
  readonly operationId: string;
  /** `refKey` of the target. */
  readonly target: string;
  readonly signed: boolean;
}

interface Change extends OpenChange {
  /** The state it started from, null if nobody said so. */
  readonly beforeDigest: string | null;
  readonly principalId: string;
  readonly isOpen: boolean;
}

/** One step of an approved plan whose sender was interrupted. The planner names it. */
export interface UnsentChange {
  readonly context: Context;
  readonly approvalRef: string;
  readonly planDigest: Sha256;
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly beforeDigest: Sha256 | null;
}

/** What the log needs to answer for a step that has no receipt of its own. */
export interface AuditHost {
  readonly approvals: Pick<ApprovalStore, "usedFor">;
  readonly evidenceClass: "synthetic" | "observed";
}

/** A change as it follows from the chain. */
type Replayed = Omit<Change, "signed" | "isOpen"> & {
  signed: boolean;
  isOpen: boolean;
  outcome: string | null;
};

const changeIn = (row: Row): Omit<Change, "isOpen"> => ({
  ...{ id: String(row["id"]), requestId: String(row["requestId"]) },
  ...{ principalId: String(row["principalId"]), approvalRef: String(row["approvalRef"]) },
  ...{ operationId: String(row["operationId"]), target: String(row["target"]) },
  beforeDigest: row["beforeDigest"] as string | null,
  signed: row["signedAt"] !== null,
});

/**
 * The change that a result or a reading is about, given all of them, oldest first.
 *
 * A result belongs to the request and principal that sent it. One that sent nothing says nothing
 * about a change that was signed before. A reading comes later, perhaps from somebody else. It
 * names the approval and is about the open change of its target, else the last step that was sent: it may confirm or correct the answer, but not
 * rewrite a step that others were built on.
 */
function changeOf<C extends Change>(
  receipt: ActivityReceipt,
  changes: readonly C[],
): C | undefined {
  const { kind, operationId, target, requestId, principalId, approvalRef, attempt } = receipt;
  const { beforeDigest } = receipt;
  if (target === null) return undefined;
  const isIt = (c: C) => c.operationId === operationId && c.target === refKey(target);
  if (kind === "reconciliation") {
    const steps = changes.filter((c) => c.approvalRef === approvalRef);
    // Nobody knows yet how an open one ended, and a target has one at most.
    const open = steps.find((c) => c.isOpen && isIt(c));
    // Two steps on one target start from different states, so a late reading of one gives itself away.
    const starts = (c: C) => startsFrom(c.beforeDigest, beforeDigest);
    if (open !== undefined) return starts(open) ? open : undefined;
    // An intent that ended without being signed changed nothing, so it closes no step.
    const last = steps.findLast((c) => c.signed) ?? steps.at(-1);
    return last !== undefined && isIt(last) && starts(last) ? last : undefined;
  }
  const isOwn = (c: C) => c.requestId === requestId && c.principalId === principalId;
  return changes.find((c) => c.isOpen && isIt(c) && isOwn(c) && (!c.signed || attempt > 0));
}
/** Unknown on either side fits everything. */
const startsFrom = (a: string | null, b: string | null) => a === null || b === null || a === b;

/** After `unknown` and `partial` nobody can say yet that the step is done, or that it is not. */
const outcomeOf = ({ status }: ActivityReceipt) =>
  status === "unknown" || status === "partial" ? null : status;

const LIST = "activity.receipts.list";
const start = (project: string) => structuredDigest("cloudflare-activity-start/v1", project);
const link = (project: string, seq: number, prior: string, body: string): Sha256 =>
  structuredDigest("cloudflare-activity-link/v1", [project, seq, prior, body]);
const bodyDigestOf = (entry: Entry) => structuredDigest("cloudflare-activity-body/v1", entry);
const refuse = (rule: string) => new ConnectorError("audit_unavailable", rule);

/**
 * One chain of receipts per project. Each link covers the one before it, so a change, a gap or a
 * reordering shows. Someone who can write the file can also rebuild the whole chain: only a
 * checkpoint kept elsewhere shows that, and that receipts were cut off at the end.
 */
export class ActivityLog implements AuditSink {
  readonly #store: IdentityStore;
  readonly #grants: GrantRegistry;
  readonly #clock: Pick<Clock, "now">;
  readonly #host: AuditHost;
  readonly #cursors: CursorSealer;

  constructor(
    store: IdentityStore,
    grants: GrantRegistry,
    clock: Pick<Clock, "now">,
    host: AuditHost,
    cursors = new CursorSealer(),
  ) {
    this.#store = store;
    this.#grants = grants;
    this.#clock = clock;
    this.#host = host;
    this.#cursors = cursors;
  }

  /** Rejects when it cannot be written. The caller must then change nothing and show nothing. */
  append(event: ActivityEvent): Promise<{ eventId: string; digest: Sha256 }> {
    return Promise.resolve().then(() => {
      let receipt: ActivityReceipt;
      try {
        if (["schema", "id", "salt", "at"].some((key) => Object.hasOwn(event, key)))
          throw new ShapeError("event contains receipt metadata", "");
        receipt = receiptShape({ ...event, ...this.#stamp(), schema: "activity-receipt/2" });
      } catch (error) {
        throw refuse(error instanceof ShapeError ? error.message : "event is not plain data");
      }
      try {
        return this.#store.transaction(() => {
          const written = this.#write(receipt);
          this.#track(receipt);
          return written;
        });
      } catch (error) {
        throw error instanceof ConnectorError ? error : refuse("the receipt was not written");
      }
    });
  }

  /** Changes of a project that have no known result, whoever made them. */
  open(project: string): OpenChange[] {
    return this.#store
      .all("SELECT * FROM changes WHERE project = ? AND outcome IS NULL", project)
      .map((row) => ({
        id: String(row["id"]),
        requestId: String(row["requestId"]),
        approvalRef: String(row["approvalRef"]),
        operationId: String(row["operationId"]),
        target: String(row["target"]),
        signed: row["signedAt"] !== null,
      }));
  }

  /** How many steps of an approved plan are done. */
  done(approvalRef: string): number {
    const row = this.#store.get(
      "SELECT count(*) AS n FROM changes WHERE approvalRef = ? AND outcome = 'ok'",
      approvalRef,
    );
    return Number(row?.["n"]);
  }

  /** How many requests were signed for an approved plan. Each step gets one, however it ended. */
  signed(approvalRef: string): number {
    const row = this.#store.get(
      "SELECT count(*) AS n FROM changes WHERE approvalRef = ? AND signedAt IS NOT NULL",
      approvalRef,
    );
    return Number(row?.["n"]);
  }

  /** Marks an intent as signed, also in the chain. Only the first caller gets true. */
  sign(intentId: string): boolean {
    return this.#store.transaction(() => {
      const stamp = this.#stamp();
      const sql =
        "UPDATE changes SET signedAt = ? WHERE id = ? AND signedAt IS NULL AND outcome IS NULL";
      if (this.#store.run(sql, stamp.at, intentId) !== 1) return false;
      const row = this.#store.get("SELECT body FROM events WHERE id = ?", intentId);
      const about = row === undefined ? null : tryParse(row);
      if (about === null) throw refuse("the intent cannot be read");
      const { projectKey, evidenceClass } = about;
      this.#write(
        signatureShape({
          ...{ schema: "activity-signature/1", ...stamp },
          ...{ projectKey, evidenceClass, about: intentId },
        }),
      );
      return true;
    });
  }

  /**
   * True only if no request was signed for this step. An intent that is still open is closed in
   * the same transaction, so a late signature finds an outcome and is refused. The chain keeps a
   * mark, so an intent that comes later, from a sender that slept, is refused too. False if a
   * request was signed. It throws when it cannot tell.
   */
  closeUnsent(given: UnsentChange): Promise<boolean> {
    return Promise.resolve().then(() => {
      const { approvalRef, planDigest, operationId, target, beforeDigest } = given;
      const {
        projectKey: project,
        principalId,
        requestId,
        environment,
      } = requireContext(given.context);
      const key = refKey(target);
      return this.#store.transaction(() => {
        const binding = this.#host.approvals.usedFor(approvalRef);
        const steps = binding?.steps.filter(
          (step) => step.operationId === operationId && refKey(step.target) === key,
        );
        if (
          steps === undefined ||
          steps.length === 0 ||
          binding?.projectKey !== project ||
          binding.environment !== environment ||
          binding.planDigest !== planDigest
        ) {
          throw refuse("this is not a step of a plan in use");
        }
        // The one who asked for the plan may settle it, also after the grant has ended.
        // Anybody else needs a grant for this operation on this target.
        const held = this.#grants.holdings(given.context);
        const isGranted =
          !("reason" in held) &&
          held.grant.allowedOperationIds.includes(operationId) &&
          held.items.some((item) => refKey(item.ref) === key);
        if (binding.requestedBy !== principalId && !isGranted) {
          throw refuse("this caller has no part in the plan");
        }
        const all = this.#store
          .all(
            `SELECT * FROM changes WHERE project = ? AND approvalRef = ? AND operationId = ?
               AND target = ?`,
            ...[project, approvalRef, operationId, key],
          )
          .map((row) => ({ ...changeIn(row), isOpen: row["outcome"] === null }));
        const about = all.filter(({ beforeDigest: from }) => startsFrom(from, beforeDigest));
        const others = all.filter((change) => !about.includes(change));
        // The start that the caller names is wrong, or there is one step more than the plan has.
        if (
          others.some((change) => change.isOpen) ||
          (about.length === 0 && others.filter((change) => change.signed).length >= steps.length)
        ) {
          throw refuse("the step began from another state");
        }
        const isSigned = about.some((change) => change.signed);
        const open = about.find((change) => change.isOpen);
        if (isSigned) {
          if (about.every((change) => change.signed)) return false;
          throw refuse("two steps cannot be told apart");
        }
        const step = { approvalRef, operationId, target, beforeDigest };
        if (!this.#isUnsent(project, step)) {
          const { evidenceClass } = this.#host;
          this.#write(
            unsentShape({
              ...{ schema: "activity-unsent/1", ...this.#stamp(), projectKey: project },
              ...{ evidenceClass, principalId, ...step },
            }),
          );
        }
        if (open === undefined) return true;
        const row = this.#store.get("SELECT body FROM events WHERE id = ?", open.id);
        const intent = row === undefined ? null : tryParse(row);
        if (!isReceipt(intent)) throw refuse("the intent cannot be read");
        const stamp = this.#stamp();
        const receipt = SHAPES[intent.schema]({
          ...{ ...intent, ...stamp, kind: "reconciliation", principalId, requestId },
          ...{ attempt: 0, status: "failed", errorCode: "network_failure" },
          ...{ startedAt: stamp.at, finishedAt: stamp.at },
        });
        this.#write(receipt);
        this.#track(receipt);
        return true;
      });
    });
  }

  /**
   * Removes the content of a receipt and says so in the chain. The link stays, so this cannot be
   * done quietly. What belongs to a change stays: which steps are left to do depends on it.
   */
  withdraw(project: string, id: string, reason: string): void {
    this.#store.transaction(() => {
      const row = this.#store.get(
        "SELECT body FROM events WHERE project = ? AND id = ? AND body IS NOT NULL",
        project,
        id,
      );
      const entry = row === undefined ? null : tryParse(row);
      if (!isReceipt(entry)) throw new ShapeError("no such receipt", "");
      const { requestId, approvalRef, evidenceClass } = entry;
      const change = this.#store.get(
        "SELECT id FROM changes WHERE project = ? AND (requestId = ? OR approvalRef = ?)",
        ...[project, requestId, approvalRef],
      );
      if (change !== undefined) throw new ShapeError("the receipt belongs to a change", "");
      this.#write(
        tombstoneShape({
          ...{ schema: "activity-tombstone/1", ...this.#stamp() },
          ...{ projectKey: project, evidenceClass, about: id, reason },
        }),
      );
      this.#store.run("UPDATE events SET body = NULL WHERE id = ?", id);
    });
  }

  /** Keep this outside the store. `verify` compares it with what the store then says. */
  checkpoint(project: string): Checkpoint {
    const last = this.#last(project);
    return { projectKey: project, seq: last?.seq ?? 0, digest: last?.digest ?? start(project) };
  }

  verify(project: string, earlier: Checkpoint | null = null): ChainReport {
    // Another process may write meanwhile. Chain and changes are read as they were at one moment.
    return this.#store.transaction(() => this.#verify(project, earlier));
  }

  #verify(project: string, earlier: Checkpoint | null): ChainReport {
    const problems: string[] = [];
    const rows = this.#store.all("SELECT * FROM events WHERE project = ? ORDER BY seq", project);
    const byEvidence = { synthetic: 0, observed: 0 };
    const tombstones = new Set<string>();
    const removed = new Set<string>();
    const seen: Entry[] = [];
    const digests = new Map<number, string>([[0, start(project)]]);
    let prior: string = start(project);
    let expected = 1;
    for (const row of rows) {
      const seq = Number(row["seq"]);
      if (seq !== expected) problems.push(`missing_link_before_${seq}`);
      if (row["prior"] !== prior) problems.push(`broken_link_at_${seq}`);
      const bodyDigest = String(row["bodyDigest"]);
      if (link(project, seq, String(row["prior"]), bodyDigest) !== row["digest"]) {
        problems.push(`changed_link_at_${seq}`);
      }
      if (row["body"] === null) removed.add(String(row["id"]));
      else {
        const entry = tryParse(row);
        if (
          entry?.id !== row["id"] ||
          entry?.projectKey !== project ||
          bodyDigestOf(entry) !== bodyDigest
        ) {
          problems.push(`changed_receipt_at_${seq}`);
        } else {
          byEvidence[entry.evidenceClass] += 1;
          if (entry.schema === "activity-tombstone/1") tombstones.add(entry.about);
          seen.push(entry);
        }
      }
      prior = String(row["digest"]);
      digests.set(seq, prior);
      expected = seq + 1;
    }
    for (const id of removed) if (!tombstones.has(id)) problems.push("removed_without_tombstone");
    if (!this.#changesAgree(project, seen)) problems.push("changes_differ");
    if (earlier !== null && digests.get(earlier.seq) !== earlier.digest) {
      problems.push("checkpoint_not_in_chain");
    }
    return { problems, receipts: rows.length, withdrawn: removed.size, byEvidence };
  }

  /** The caller's own project and environment, oldest first. */
  page(
    given: Context,
    filter: ReceiptFilter,
    options: { readonly cursor: string | null; readonly limit: number },
  ): Outcome<{ readonly receipts: readonly ReceiptView[] }> {
    const now = this.#clock.now();
    const provenance = (shown: readonly ReceiptView[] | null): Provenance => {
      const items = shown?.length ?? null;
      const real = shown?.length !== 0 && shown?.every((r) => r.evidenceClass === "observed");
      return {
        ...{ operationId: LIST, operationVersion: 1, manifestDigest: null },
        evidenceClass: real === true ? "observed" : "synthetic",
        observedAt: new Date(now).toISOString(),
        coverage: {
          ...{ complete: items !== null, items, pages: items === null ? null : 1 },
          missing: items === null ? ["receipts"] : [],
        },
        ...{ requests: 0, providerRequestId: null },
      };
    };
    try {
      const context = requireContext(given);
      const held = this.#grants.holdings(context);
      if ("reason" in held) throw new ConnectorError("policy_denied", held.reason);
      let limit: number;
      let query: ReceiptFilter & { limit: number };
      try {
        limit = integer(1, 100)(options.limit, "/limit");
        query = { ...filterShape(filter, "/filter"), limit };
      } catch (error) {
        if (error instanceof ShapeError) throw new ConnectorError("invalid_request", error.message);
        throw error;
      }
      const binding = { context, operationId: LIST, query, revision: held.revision };
      const { cursor } = options;
      const after = cursor === null ? 0 : Number(this.#cursors.open(binding, cursor, now));
      const rows = this.#store.all(
        `SELECT seq, body FROM events WHERE project = ?1 AND seq > ?2 AND body IS NOT NULL
           AND json_extract(body, '$.environment') = ?8
           AND (?3 IS NULL OR json_extract(body, '$.operationId') = ?3)
           AND (?4 IS NULL OR json_extract(body, '$.status') = ?4)
           AND (?5 IS NULL OR json_extract(body, '$.at') >= ?5)
           AND (?6 IS NULL OR json_extract(body, '$.at') < ?6)
         ORDER BY seq LIMIT ?7`,
        ...[context.projectKey, after, query.operationId, query.status, query.from, query.to],
        ...[limit + 1, context.environment],
      );
      const shown = rows.slice(0, limit);
      const receipts = shown.map((row): ReceiptView => {
        const entry = tryParse(row);
        if (!isReceipt(entry)) throw refuse("a receipt cannot be read");
        const { salt: _salt, schema: _schema, ...view } = entry;
        return { operationVersion: "unknown", manifestDigest: "unknown", ...view };
      });
      const next =
        rows.length > limit
          ? this.#cursors.seal(binding, String(shown.at(-1)?.["seq"]), now)
          : null;
      return succeed({ receipts }, provenance(receipts), next);
    } catch (error) {
      return fail(error, provenance(null));
    }
  }

  #stamp() {
    return {
      id: `evt_${randomUUID()}`,
      salt: randomBytes(16).toString("hex"),
      at: new Date(this.#clock.now()).toISOString(),
    };
  }

  #write(entry: Entry): { eventId: string; digest: Sha256 } {
    const last = this.#last(entry.projectKey);
    const seq = (last?.seq ?? 0) + 1;
    const prior = last?.digest ?? start(entry.projectKey);
    const bodyDigest = bodyDigestOf(entry);
    const digest = link(entry.projectKey, seq, prior, bodyDigest);
    this.#store.run(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)",
      ...[entry.projectKey, seq, entry.id, prior, bodyDigest, digest, canonicalize(entry)],
    );
    return { eventId: entry.id, digest };
  }

  /** Whether this step was closed as never sent. */
  #isUnsent(
    project: string,
    step: Pick<UnsentChange, "approvalRef" | "operationId" | "target" | "beforeDigest">,
  ): boolean {
    return this.#store
      .all(
        `SELECT body FROM events WHERE project = ? AND json_extract(body, '$.schema') = ?
           AND json_extract(body, '$.approvalRef') = ?`,
        ...[project, "activity-unsent/1", step.approvalRef],
      )
      .some((row) => {
        const mark = tryParse(row);
        if (mark?.schema !== "activity-unsent/1") throw refuse("a mark cannot be read");
        return (
          mark.operationId === step.operationId &&
          refKey(mark.target) === refKey(step.target) &&
          startsFrom(mark.beforeDigest, step.beforeDigest)
        );
      });
  }

  /** Opens and settles changes. A receipt that contradicts what is known is not written. */
  #track(receipt: ActivityReceipt): void {
    const { kind, projectKey: project, requestId, operationId, approvalRef } = receipt;
    const { status } = receipt;
    if (kind === "intent" ? status !== "pending" : kind !== "decision" && status === "pending") {
      throw refuse("the status does not fit the kind");
    }
    // What a tool did. The operations below it name their targets, and only they are changes.
    if (operationId.startsWith("tool.") && receipt.target === null) return;
    if (kind === "intent") {
      if (approvalRef === null || receipt.target === null || receipt.planDigest === null) {
        throw refuse("an intent names its plan, approval and target");
      }
      const { target, beforeDigest } = receipt;
      if (this.#isUnsent(project, { approvalRef, operationId, target, beforeDigest })) {
        throw refuse("this step was closed as never sent");
      }
      this.#store.run(
        "INSERT INTO changes VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
        ...[receipt.id, project, requestId, receipt.principalId, approvalRef, operationId],
        ...[refKey(receipt.target), receipt.beforeDigest],
      );
      return;
    }
    const isKnown = this.#settle(receipt);
    // A change that was refused early has a result and no intent. One that was sent has both.
    const wasSent = approvalRef !== null && ["ok", "partial", "unknown"].includes(status);
    if ((kind === "reconciliation" || (kind === "result" && wasSent)) && !isKnown) {
      throw refuse("no change fits this receipt");
    }
  }

  /** Returns whether the receipt is about a change that is known. */
  #settle(receipt: ActivityReceipt): boolean {
    if (receipt.kind !== "result" && receipt.kind !== "reconciliation") return false;
    const rows = this.#store.all(
      `SELECT * FROM changes WHERE project = ? AND (outcome IS NULL OR approvalRef = ?)
         ORDER BY rowid`,
      ...[receipt.projectKey, receipt.approvalRef],
    );
    const known = rows.map((row) => ({ ...changeIn(row), isOpen: row["outcome"] === null }));
    const change = changeOf(receipt, known);
    if (change === undefined) return false;
    if (receipt.status === "ok" && !change.signed) {
      throw refuse("no request was signed for this change");
    }
    // A reading that leaves a doubt opens the change again.
    const sql = "UPDATE changes SET outcome = ? WHERE id = ?";
    this.#store.run(sql, outcomeOf(receipt), change.id);
    return true;
  }

  /** Replays the chain and compares what comes out with the table of changes, field by field. */
  #changesAgree(project: string, entries: readonly Entry[]): boolean {
    const replayed: Replayed[] = [];
    for (const entry of entries) {
      if (entry.schema === "activity-tombstone/1" || entry.schema === "activity-unsent/1") continue;
      if (entry.schema === "activity-signature/1") {
        const change = replayed.find((c) => c.id === entry.about);
        if (change === undefined || change.signed || !change.isOpen) return false;
        change.signed = true;
        continue;
      }
      if (entry.target === null) continue;
      if (entry.kind === "intent") {
        const { id, requestId, principalId, approvalRef, operationId, target, beforeDigest } =
          entry;
        replayed.push({
          ...{ id, requestId, principalId, approvalRef: approvalRef ?? "", operationId },
          ...{ target: refKey(target), beforeDigest, signed: false, isOpen: true, outcome: null },
        });
      } else if (entry.kind !== "decision") {
        const change = changeOf(entry, replayed);
        if (change === undefined) continue;
        change.outcome = outcomeOf(entry);
        change.isOpen = change.outcome === null;
      }
    }
    const known = this.#store
      .all("SELECT * FROM changes WHERE project = ? ORDER BY rowid", project)
      .map((row) => ({ ...changeIn(row), outcome: row["outcome"] }));
    return (
      canonicalize(known) === canonicalize(replayed.map(({ isOpen: _isOpen, ...rest }) => rest))
    );
  }

  #last(project: string): { seq: number; digest: string } | null {
    const row = this.#store.get(
      "SELECT seq, digest FROM events WHERE project = ? ORDER BY seq DESC LIMIT 1",
      project,
    );
    return row === undefined ? null : { seq: Number(row["seq"]), digest: String(row["digest"]) };
  }
}

const parseJson = (row: Row): unknown => JSON.parse(String(row["body"]));

/** Null for anything but the exact text that was written: two readers could take it differently. */
function tryParse(row: Row): Entry | null {
  try {
    const body = parseJson(row);
    const { schema } = body as { schema?: unknown };
    if (typeof schema !== "string" || !Object.hasOwn(SHAPES, schema)) return null;
    const entry = SHAPES[schema as keyof typeof SHAPES](body);
    return canonicalize(entry) === row["body"] ? entry : null;
  } catch {
    return null;
  }
}
