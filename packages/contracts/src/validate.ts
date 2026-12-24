import { readFileSync } from "node:fs";
import { Ajv, type ValidateFunction } from "ajv";
import { structuredDigest } from "./canonical.ts";
import { ContractError } from "./errors.ts";
import type {
  Claim,
  Decision,
  EvidenceRecordV1,
  Receipt,
  Sha256,
  SourceRef,
  Task,
} from "./generated/records.ts";

export type EvidenceRecord = EvidenceRecordV1;
export type RecordName = EvidenceRecord["schema"];
export type RecordOf<N extends RecordName> = Extract<EvidenceRecord, { schema: N }>;
/** A record before it is sealed with its digest. */
export type Draft<R extends EvidenceRecord = EvidenceRecord> = R extends EvidenceRecord
  ? Omit<R, "digest">
  : never;

export const RECORD_NAMES = ["SourceRef", "Claim", "Task", "Receipt", "Decision"] as const;
export const SCHEMA_VERSION = 1;

const bundle = JSON.parse(
  readFileSync(new URL("../schemas/records.v1.schema.json", import.meta.url), "utf8"),
) as { $id: string };

const ajv = new Ajv({ strict: true, allErrors: false, strictRequired: false });
ajv.addSchema(bundle);
const validators = new Map<string, ValidateFunction>(
  RECORD_NAMES.map((name) => {
    const validator = ajv.getSchema(`${bundle.$id}#/$defs/${name}`);
    if (validator === undefined) throw new Error(`schema bundle has no ${name}`);
    return [name, validator];
  }),
);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new ContractError("semantic_violation", message, path);
}

/** A normalized repository-relative path. A trailing slash is allowed only for directories. */
export function isSafeRelativePath(path: string, options: { directory?: boolean } = {}): boolean {
  const body = options.directory === true && path.endsWith("/") ? path.slice(0, -1) : path;
  return (
    body.length > 0 &&
    // eslint-disable-next-line no-control-regex
    !/[\\\u0000-\u001f\u007f]/.test(body) &&
    body.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** Whether a value is a real UTC instant in the only spelling records use. */
export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

function checkTimestamps(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      checkTimestamps(item, `${path}/${i}`);
    });
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key.endsWith("At") && typeof item === "string") {
        if (!isTimestamp(item)) fail(`${path}/${key}`, "timestamp is not a real instant");
      } else checkTimestamps(item, `${path}/${key}`);
    }
  }
}

// Names that point at whatever is newest. Evidence must name one fixed revision.
const MOVING_REVISION = /^(latest|head|current|newest|published)$/i;

function checkSource({ origin, content, classification, provenance }: SourceRef): void {
  if (origin.kind === "document") {
    if (MOVING_REVISION.test(origin.revision)) {
      fail("/origin/revision", "revision does not name fixed content");
    }
    if (origin.provider === "synthetic" && provenance.evidenceClass !== "synthetic") {
      fail("/provenance/evidenceClass", "a synthetic source is labelled as observed");
    }
    const { startOffset: start, endOffset: end } = origin.locator;
    if ((start === null) !== (end === null)) {
      fail("/origin/locator", "offsets must both be set or both be null");
    }
    if (start !== null && end !== null && end <= start) {
      fail("/origin/locator/endOffset", "range is empty or reversed");
    }
    if (start !== null && end !== null && end - start !== content.byteLength) {
      fail("/content/byteLength", "content is not the located range");
    }
    if (origin.provider === "drive" && classification === "public") {
      fail("/classification", "Drive sources are never public");
    }
  } else if (origin.kind === "git") {
    const { path, startLine: start, endLine: end } = origin.locator;
    if (!isSafeRelativePath(path)) fail("/origin/locator/path", "path is not normalized");
    if ((start === null) !== (end === null)) {
      fail("/origin/locator", "lines must both be set or both be null");
    }
    if (start !== null && end !== null && end < start) {
      fail("/origin/locator/endLine", "range is reversed");
    }
  } else {
    if (!isSafeRelativePath(origin.locator.workflow)) {
      fail("/origin/locator/workflow", "path is not normalized");
    }
    if (origin.locator.member !== null && !isSafeRelativePath(origin.locator.member)) {
      fail("/origin/locator/member", "path is not normalized");
    }
  }
  if (content.byteLength === 0) fail("/content/byteLength", "located evidence is empty");
}

function checkClaim(claim: Claim): void {
  const evidenced = claim.evidence.length > 0;
  if (claim.kind === "gap") {
    if (claim.basis !== "unknown") fail("/basis", "a gap has an unknown basis");
  } else if (!evidenced) {
    fail("/evidence", "only a gap may have no evidence");
  }
  if (claim.kind === "conflict" && claim.evidence.length < 2) {
    fail("/evidence", "a conflict needs at least two sources");
  }
  const sources = claim.evidence.map((link) => link.sourceId);
  if (new Set(sources).size !== sources.length) fail("/evidence", "a source is linked twice");
  if (claim.supersedes.some((link) => !link.id.startsWith("clm_"))) {
    fail("/supersedes", "a claim supersedes only claims");
  }
  if (claim.supersedes.some((link) => link.id === claim.id)) {
    fail("/supersedes", "a claim cannot supersede itself");
  }
  if (claim.expiresAt !== null && claim.expiresAt <= claim.createdAt) {
    fail("/expiresAt", "claim expires before it exists");
  }
}

function checkTask(task: Task): void {
  if (task.dependsOn.includes(task.id)) fail("/dependsOn", "task depends on itself");
  task.fileScopes.forEach((scope, i) => {
    if (!isSafeRelativePath(scope, { directory: true })) {
      fail(`/fileScopes/${i}`, "scope is not normalized");
    }
  });
  if (task.role === "writer" && task.fileScopes.length === 0) {
    fail("/fileScopes", "a writer needs an explicit scope");
  }
  if (task.role === "writer" && !task.requiresReview) {
    fail("/requiresReview", "writer output always needs review");
  }
}

function checkReceipt(receipt: Receipt): void {
  if (receipt.finishedAt < receipt.startedAt) fail("/finishedAt", "finished before it started");
  if (receipt.createdAt < receipt.finishedAt) fail("/createdAt", "recorded before it finished");
  if (receipt.task !== null && !receipt.task.id.startsWith("tsk_")) {
    fail("/task/id", "receipt must link a task");
  }
  const ids = receipt.checks.map((check) => check.id);
  if (new Set(ids).size !== ids.length) fail("/checks", "check identifiers repeat");
  if (receipt.outcome === "pass") {
    if (receipt.checks.some((check) => check.required && check.outcome !== "pass")) {
      fail("/outcome", "a required check did not pass");
    }
  } else if (receipt.reasonCode === null) {
    fail("/reasonCode", "a non-passing outcome needs a reason");
  }
}

function checkDecision(decision: Decision): void {
  const { decidedBy, target, verdict } = decision;
  if (verdict === "approve") {
    if (decidedBy.id === target.authoredBy) fail("/decidedBy/id", "self-approval is not allowed");
    if (decidedBy.role !== "verifier" && decidedBy.role !== "owner") {
      fail("/decidedBy/role", "only a verifier or owner may approve");
    }
    if (decision.evidence.length === 0) fail("/evidence", "an approval needs evidence");
  }
  if ((decision.kind === "revocation") !== (verdict === "revoke")) {
    fail("/verdict", "a revocation, and only a revocation, revokes");
  }
  if (decision.expiresAt !== null && decision.expiresAt <= decision.createdAt) {
    fail("/expiresAt", "decision expires before it exists");
  }
}

export function computeRecordDigest(record: Draft | EvidenceRecord): Sha256 {
  const body: Partial<EvidenceRecord> = { ...record };
  delete body.digest;
  return structuredDigest(`record/${record.schema}/v${record.schemaVersion}`, body);
}

/** Validates shape, semantics and digest. Throws ContractError. Never repairs its input. */
export function validateRecord(value: unknown): EvidenceRecord {
  if (!isPlainObject(value)) throw new ContractError("schema_violation", "record is not an object");
  const { schema, schemaVersion } = value;
  const validator = typeof schema === "string" ? validators.get(schema) : undefined;
  if (validator === undefined) {
    throw new ContractError("unknown_schema", "record type is not recognised", "/schema");
  }
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new ContractError(
      "unsupported_version",
      `only version ${SCHEMA_VERSION} is supported`,
      "/schemaVersion",
    );
  }
  if (!validator(value)) {
    const error = validator.errors?.[0];
    throw new ContractError(
      "schema_violation",
      error?.keyword ?? "does not match the schema",
      error?.instancePath ?? "",
    );
  }
  const record = value as unknown as EvidenceRecord;
  checkTimestamps(record, "");
  switch (record.schema) {
    case "SourceRef":
      checkSource(record);
      break;
    case "Claim":
      checkClaim(record);
      break;
    case "Task":
      checkTask(record);
      break;
    case "Receipt":
      checkReceipt(record);
      break;
    case "Decision":
      checkDecision(record);
      break;
  }
  if (computeRecordDigest(record) !== record.digest) {
    throw new ContractError("digest_mismatch", "content does not match its digest", "/digest");
  }
  return record;
}

/** Adds the digest to a draft and validates the result. */
export function sealRecord<N extends RecordName>(draft: Draft<RecordOf<N>>): RecordOf<N> {
  const record = { ...draft, digest: computeRecordDigest(draft) };
  return validateRecord(record) as RecordOf<N>;
}
