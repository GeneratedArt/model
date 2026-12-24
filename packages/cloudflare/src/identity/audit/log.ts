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

const receiptShape = object({
  ...common,
  schema: oneOf(["activity-receipt/1"]),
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
});
export type ActivityReceipt = Parsed<typeof receiptShape>;

/** Says that a receipt's content was removed, and why. */
const tombstoneShape = object({
  ...common,
  schema: oneOf(["activity-tombstone/1"]),
  about: eventId,
  reason: code,
});
type Tombstone = Parsed<typeof tombstoneShape>;
type Entry = ActivityReceipt | Tombstone;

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

/** What a caller may see. The salt would make removed content easier to guess. */
export type ReceiptView = Omit<ActivityReceipt, "salt" | "schema">;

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
  readonly principalId: string;
  readonly isOpen: boolean;
}

/**
 * The change that a result or a reading is about, given all of them, oldest first.
 *
 * A result belongs to the request and principal that sent it. One that sent nothing says nothing
 * about a change that was signed before. A reading comes later, perhaps from somebody else. It
 * names the approval and is about its last step: it may confirm or correct the answer, but not
 * rewrite a step that others were built on.
 */
function changeOf<C extends Change>(
  receipt: ActivityReceipt,
  changes: readonly C[],
): C | undefined {
  const { kind, operationId, target, requestId, principalId, approvalRef, attempt } = receipt;
  if (target === null) return undefined;
  const isIt = (c: C) => c.operationId === operationId && c.target === refKey(target);
  if (kind === "reconciliation") {
    const last = changes.findLast((c) => c.approvalRef === approvalRef);
    return last !== undefined && isIt(last) ? last : undefined;
  }
  const isOwn = (c: C) => c.requestId === requestId && c.principalId === principalId;
  return changes.find((c) => c.isOpen && isIt(c) && isOwn(c) && (!c.signed || attempt > 0));
}
/** After `unknown` and `partial` nobody can say yet that the step is done, or that it is not. */
const settles = ({ kind, status }: ActivityReceipt) =>
  kind !== "decision" && status !== "unknown" && status !== "partial";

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
  readonly #cursors: CursorSealer;

  constructor(
    store: IdentityStore,
    grants: GrantRegistry,
    clock: Pick<Clock, "now">,
    cursors = new CursorSealer(),
  ) {
    this.#store = store;
    this.#grants = grants;
    this.#clock = clock;
    this.#cursors = cursors;
  }

  /** Rejects when it cannot be written. The caller must then change nothing and show nothing. */
  append(event: ActivityEvent): Promise<{ eventId: string; digest: Sha256 }> {
    return Promise.resolve().then(() => {
      let receipt: ActivityReceipt;
      try {
        receipt = receiptShape({ schema: "activity-receipt/1", ...this.#stamp(), ...event });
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

  /** Marks an intent as signed. Only the first caller gets true. */
  sign(intentId: string): boolean {
    const now = new Date(this.#clock.now()).toISOString();
    const sql =
      "UPDATE changes SET signedAt = ? WHERE id = ? AND signedAt IS NULL AND outcome IS NULL";
    return this.#store.run(sql, now, intentId) === 1;
  }

  /**
   * Removes the content of a receipt and says so in the chain. The link stays, so this cannot be
   * done quietly. Receipts of a change that is still open cannot be withdrawn.
   */
  withdraw(project: string, id: string, reason: string): void {
    this.#store.transaction(() => {
      const row = this.#store.get(
        "SELECT body FROM events WHERE project = ? AND id = ? AND body IS NOT NULL",
        project,
        id,
      );
      const entry = row === undefined ? null : tryParse(row);
      if (entry?.schema !== "activity-receipt/1") throw new ShapeError("no such receipt", "");
      const { requestId, evidenceClass } = entry;
      if (this.open(project).some((c) => c.requestId === requestId)) {
        throw new ShapeError("the change has no known result", "");
      }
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
    const problems: string[] = [];
    const rows = this.#store.all("SELECT * FROM events WHERE project = ? ORDER BY seq", project);
    const byEvidence = { synthetic: 0, observed: 0 };
    const tombstones = new Set<string>();
    const removed = new Set<string>();
    const seen: ActivityReceipt[] = [];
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
          else seen.push(entry);
        }
      }
      prior = String(row["digest"]);
      digests.set(seq, prior);
      expected = seq + 1;
    }
    for (const id of removed) if (!tombstones.has(id)) problems.push("removed_without_tombstone");
    if (!this.#changesAgree(project, seen, removed)) problems.push("changes_differ");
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
      const receipts = shown.map((row) => {
        const { salt: _salt, schema: _schema, ...view } = receiptShape(parseJson(row));
        return view;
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
      this.#store.run(
        "INSERT INTO changes VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
        ...[receipt.id, project, requestId, receipt.principalId, approvalRef, operationId],
        refKey(receipt.target),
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
    const known = rows.map((row): Change => ({
      ...{ id: String(row["id"]), requestId: String(row["requestId"]) },
      ...{ principalId: String(row["principalId"]), approvalRef: String(row["approvalRef"]) },
      ...{ operationId: String(row["operationId"]), target: String(row["target"]) },
      ...{ signed: row["signedAt"] !== null, isOpen: row["outcome"] === null },
    }));
    const change = changeOf(receipt, known);
    if (change === undefined) return false;
    if (settles(receipt)) {
      const sql = "UPDATE changes SET outcome = ? WHERE id = ?";
      this.#store.run(sql, receipt.status, change.id);
    }
    return true;
  }

  /** Replays the receipts that are left and compares them with the table of changes. */
  #changesAgree(
    project: string,
    receipts: readonly ActivityReceipt[],
    removed: ReadonlySet<string>,
  ): boolean {
    const rows = this.#store.all("SELECT * FROM changes WHERE project = ?", project);
    const signed = new Set(rows.filter((r) => r["signedAt"] !== null).map((r) => String(r["id"])));
    const expected: (Change & { outcome: string | null })[] = [];
    const complete = removed.size === 0;
    for (const r of receipts) {
      if (r.target === null) continue;
      if (r.kind === "intent") {
        expected.push({
          ...{ id: r.id, requestId: r.requestId, principalId: r.principalId },
          ...{ approvalRef: r.approvalRef ?? "", operationId: r.operationId },
          ...{ target: refKey(r.target) },
          ...{ signed: signed.has(r.id), isOpen: true, outcome: null },
        });
      } else if (settles(r)) {
        const change = changeOf(r, expected);
        if (change !== undefined) Object.assign(change, { isOpen: false, outcome: r.status });
      }
    }
    const known = new Map(rows.map((row) => [String(row["id"]), row["outcome"]]));
    const ids = new Set(expected.map((change) => change.id));
    // A withdrawn receipt took its part of the story with it, and it was settled by then.
    return (
      expected.every(({ id, outcome }) => {
        const is = known.get(id);
        return is === outcome || (!complete && is !== null && is !== undefined);
      }) && [...known.keys()].every((id) => ids.has(id) || removed.has(id))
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

function tryParse(row: Row): Entry | null {
  try {
    const body = parseJson(row);
    const { schema } = body as { schema?: unknown };
    return schema === "activity-tombstone/1" ? tombstoneShape(body) : receiptShape(body);
  } catch {
    return null;
  }
}
