import { DatabaseSync } from "node:sqlite";
import {
  canonicalize,
  decodeUtf8,
  sha256,
  structuredDigest,
  type Sha256,
} from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  MAX_DOCUMENT_BYTES,
  refKey,
  requireContext,
  RESOURCE_REF_SCHEMA,
  type Clock,
  type Context,
  type ResourceRef,
  type Schema,
} from "../../core/contracts/index.ts";
import {
  closed,
  conflict,
  DAY,
  orNull,
  row,
  rows,
  type ChangePlanner,
  type Reader,
  type Row,
} from "../planner/index.ts";

// What a reviewed D1 migration would do. It is worked out on an empty copy of the schema in
// memory. Nothing here can run SQL at the provider.

export interface MigrationFile {
  /** For example `0004_add_index.sql`. */
  readonly name: string;
  /** Digest of the reviewed bytes. */
  readonly digest: Sha256;
}

/** Proof that a backup of this database was really restored somewhere. */
export interface RestoreTest {
  readonly database: ResourceRef;
  /** Opaque name of the evidence. */
  readonly evidenceRef: string;
  readonly restoredAt: string;
}

export interface MigrationInput {
  readonly database: ResourceRef;
  /** Every migration of the project, in order. */
  readonly files: readonly MigrationFile[];
  /** The ones that were applied, with the digests they had then. */
  readonly applied: readonly MigrationFile[];
  readonly restoreTest: RestoreTest | null;
}

export interface MigrationReport {
  readonly schema: "D1MigrationDryRun";
  readonly version: 2;
  readonly projectKey: string;
  /** What the provider was asked with. Nothing was changed there. */
  readonly operations: readonly string[];
  readonly policyRevision: string;
  readonly grantRevision: string;
  /** Names the operations with their permissions and the revision of the API they follow. */
  readonly manifestDigest: Sha256;
  readonly evidenceClass: "synthetic" | "observed";
  readonly database: ResourceRef;
  readonly pending: readonly MigrationFile[];
  /** Digest of the schema the dry run started from. */
  readonly schemaDigest: Sha256;
  readonly differences: readonly string[];
  /** Statements that change rows. They were not run. */
  readonly dataStatements: number;
  readonly isDestructive: boolean;
  readonly restore: "proven" | "unproven" | "unavailable";
  /** When the provider was asked for the schema. */
  readonly inspectedAt: string;
  /** When a backup was last restored somewhere. Null unless that is proven. */
  readonly restoredAt: string | null;
  /** Any of these makes the migration ineligible. */
  readonly problems: readonly string[];
  readonly notes: readonly string[];
  /** What to do instead of undoing it. */
  readonly alternative: string;
  /** Whether an owner could be asked. It is not an approval, and nothing here applies it. */
  readonly isEligible: boolean;
  readonly digest: Sha256;
}

const MAX_SQL = 100_000;
const MAX_STATEMENTS = 200;
const RESTORE_TEST_DAYS = 7;
const OPERATIONS = ["d1.schema.inspect", "d1.bookmark.get"] as const;

/** Longer than any name and type that a person would review. */
const MAX_DIFFERENCE = 2000;
const text = (maxLength: number): Schema => ({ type: "string", maxLength });
const matching = (pattern: string): Schema => ({ type: "string", pattern });
const list = (maxItems: number, items: Schema): Schema => ({ type: "array", maxItems, items });
const DIGEST = matching("^sha256:[0-9a-f]{64}$");
const INSTANT = matching("^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$");
const FILES = list(1000, closed({ name: text(100), digest: DIGEST }));

const checkInput = compileSchema<MigrationInput>(
  closed({
    ...{ database: RESOURCE_REF_SCHEMA, files: FILES, applied: FILES },
    restoreTest: orNull(
      closed({
        ...{
          database: RESOURCE_REF_SCHEMA,
          evidenceRef: matching("^[A-Za-z][A-Za-z0-9_-]{2,79}$"),
        },
        restoredAt: INSTANT,
      }),
    ),
  }),
);

const checkReport = compileSchema<MigrationReport>(
  closed({
    ...{ schema: { const: "D1MigrationDryRun" }, version: { const: 2 } },
    ...{ projectKey: text(63), operations: list(10, { enum: [...OPERATIONS] }) },
    ...{ policyRevision: text(200), grantRevision: text(200), manifestDigest: DIGEST },
    ...{ evidenceClass: { enum: ["synthetic", "observed"] }, database: RESOURCE_REF_SCHEMA },
    ...{ pending: FILES, schemaDigest: DIGEST, differences: list(100_000, text(MAX_DIFFERENCE)) },
    ...{ dataStatements: { type: "integer", minimum: 0 }, isDestructive: { type: "boolean" } },
    ...{ restore: { enum: ["proven", "unproven", "unavailable"] }, inspectedAt: INSTANT },
    ...{
      restoredAt: orNull(INSTANT),
      problems: list(1000, text(200)),
      notes: list(1000, text(200)),
    },
    ...{ alternative: text(200), isEligible: { type: "boolean" }, digest: DIGEST },
  }),
);

const reportDigest = (report: Omit<MigrationReport, "digest">) =>
  structuredDigest("d1-migration-dry-run/v2", report);

/** Checks the shape of a report and that nobody changed it. It does not say who made it. */
export function parseMigrationReport(value: unknown): MigrationReport {
  const report = checkReport(value);
  const { digest, ...content } = report;
  if (reportDigest(content) !== digest) {
    throw new ConnectorError("plan_mismatch", "the dry run was changed");
  }
  return report;
}

/** Splits SQL into statements without comments. Strings stay as they are. */
export function splitSql(sql: string): string[] {
  const token =
    /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\s\S]/g;
  const statements = [""];
  for (const [part] of sql.matchAll(token)) {
    if (part === ";") statements.push("");
    else if (part.startsWith("--") || part.startsWith("/*"))
      statements.push(`${statements.pop()} `);
    else statements.push(`${statements.pop()}${part}`);
  }
  return statements.map((one) => one.trim()).filter((one) => one !== "");
}

type Kind = "schema" | "destructive_schema" | "data" | "destructive_data" | "refused";

/** Only what is listed is known. The rest, such as ATTACH, PRAGMA and triggers, is refused. */
function classify(statement: string): Kind {
  // Names and strings must not look like keywords.
  const words = statement
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g, " x ")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/ ?\. ?/g, ".")
    .trim();
  if (/^CREATE TABLE /.test(words)) {
    // A table that replaces rows on a conflict would do so later, in a plain INSERT.
    const isOdd = /\b(AS|SELECT)\b(?! ?\()|\bON CONFLICT REPLACE\b/.test(words);
    return isOdd ? "refused" : "schema";
  }
  if (/^CREATE (UNIQUE )?INDEX /.test(words)) return "schema";
  if (/^DROP TABLE /.test(words)) return "destructive_schema";
  if (/^DROP INDEX /.test(words)) return "schema";
  if (/^ALTER TABLE /.test(words)) {
    return /^ALTER TABLE \S+ ADD /.test(words) ? "schema" : "destructive_schema";
  }
  if (/^(INSERT OR REPLACE|REPLACE|UPDATE|DELETE) /.test(words)) return "destructive_data";
  if (/^INSERT /.test(words)) return /\bDO UPDATE\b/.test(words) ? "destructive_data" : "data";
  return "refused";
}

const quoted = (name: unknown) => `"${String(name).replaceAll('"', '""')}"`;

/**
 * A copy of the tables and indexes the provider reports, with one row of nothing in each table.
 * Some statements fail only if there are rows.
 */
function copySchema(database: DatabaseSync, objects: readonly Row[]): void {
  const tables = new Map<string, Row[]>();
  for (const one of objects) {
    if (one["kind"] !== "table" || one["column_name"] === null) continue;
    const name = String(one["object"]);
    tables.set(name, [...(tables.get(name) ?? []), one]);
  }
  for (const [name, columns] of tables) {
    const parts = columns.map(({ column_name: column, column_type: type }) => {
      const safe = /^[A-Za-z0-9 (),]{0,40}$/.test(String(type)) ? String(type) : "";
      return `${quoted(column)} ${safe}`;
    });
    const keys = columns
      .filter((column) => Number(column["primary_key"]) > 0)
      .toSorted((a, b) => Number(a["primary_key"]) - Number(b["primary_key"]))
      .map((column) => quoted(column["column_name"]));
    if (keys.length > 0) parts.push(`PRIMARY KEY (${keys.join(", ")})`);
    database.exec(`CREATE TABLE ${quoted(name)} (${parts.join(", ")})`);
    database.exec(`INSERT INTO ${quoted(name)} DEFAULT VALUES`);
  }
  for (const { kind, object, parent } of objects) {
    if (kind !== "index") continue;
    // Which columns it covers is not reported, so it stands on a constant.
    database.exec(`CREATE INDEX ${quoted(object)} ON ${quoted(parent)} (1)`);
  }
}

/** Every column and index as one line. */
function describe(database: DatabaseSync): Map<string, string> {
  const lines = new Map<string, string>();
  const objects = database
    .prepare("SELECT type, name, tbl_name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
    .all();
  for (const { type, name, tbl_name: parent } of objects) {
    lines.set(`${String(type)} ${String(name)}`, type === "index" ? `on ${String(parent)}` : "");
    if (type !== "table") continue;
    const columns = database.prepare("SELECT * FROM pragma_table_info(?)").all(String(name));
    for (const column of columns) {
      const facts = [
        ...[String(column["type"]), column["notnull"] === 1 ? "NOT NULL" : ""],
        column["dflt_value"] === null ? "" : "with a default",
        column["pk"] === 0 ? "" : "PRIMARY KEY",
      ];
      const key = `column ${String(name)}.${String(column["name"])}`;
      lines.set(key, facts.filter((fact) => fact !== "").join(" "));
    }
  }
  return lines;
}

function compare(before: Map<string, string>, after: Map<string, string>): string[] {
  const lines = [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((key) => {
    const [old, now] = [before.get(key), after.get(key)];
    if (old === now) return [];
    if (old === undefined) return [`+ ${key} ${now ?? ""}`.trim()];
    return now === undefined ? [`- ${key} ${old}`.trim()] : [`~ ${key} ${old} -> ${now}`];
  });
  return lines;
}

/** The files that are still to be applied. Refuses a history that is not the reviewed one. */
function pendingFiles({ files, applied }: MigrationInput): readonly MigrationFile[] {
  const names = files.map(({ name }) => name);
  if (names.some((name) => !/^\d{4}_[a-z0-9_]{1,80}\.sql$/.test(name))) {
    throw new ConnectorError("invalid_request", "a migration has an unusable name");
  }
  const numbers = names.map((name) => name.slice(0, 4));
  if (numbers.some((number, i) => i > 0 && number <= (numbers[i - 1] ?? ""))) {
    throw new ConnectorError("invalid_request", "the migrations are not in order");
  }
  applied.forEach(({ name, digest }, i) => {
    if (files[i]?.name !== name) throw conflict("the applied migrations are not the first ones");
    if (files[i].digest !== digest) throw conflict("an applied migration was changed later");
  });
  return files.slice(applied.length);
}

/**
 * Works out what the pending migrations would do, and whether an owner could be asked. The caller
 * needs the permission to plan changes of the database.
 */
export async function dryRunMigration(
  context: Context,
  given: MigrationInput,
  ports: {
    readonly planner: Pick<ChangePlanner, "authorize" | "reader" | "manifestDigest">;
    readonly store: { get(digest: Sha256): Uint8Array };
    readonly clock: Pick<Clock, "now">;
  },
): Promise<MigrationReport> {
  requireContext(context);
  const input = structuredClone(checkInput(given));
  const { database: target, restoreTest } = input;
  if (target.kind !== "d1_database") {
    throw new ConnectorError("invalid_request", "the target has the wrong kind");
  }
  if (target.environment !== context.environment) {
    throw new ConnectorError("policy_denied", "the target is in another environment");
  }
  const { planner } = ports;
  const decision = await planner.authorize(context, target);
  const pending = pendingFiles(input);
  if (pending.length === 0) throw new ConnectorError("invalid_request", "nothing is pending");
  const statements = pending.flatMap(({ digest }) => {
    let bytes: Uint8Array;
    try {
      bytes = ports.store.get(digest);
    } catch {
      throw new ConnectorError("plan_mismatch", "a migration file is missing");
    }
    if (sha256(bytes) !== digest) {
      throw new ConnectorError("plan_mismatch", "a migration is not the reviewed one");
    }
    if (bytes.byteLength > MAX_SQL) {
      throw new ConnectorError("invalid_request", "a migration is too large");
    }
    return splitSql(decodeUtf8(bytes));
  });
  if (statements.length > MAX_STATEMENTS) {
    throw new ConnectorError("invalid_request", "too many statements");
  }

  const now = ports.clock.now();
  const reader = planner.reader(context);
  const [answer] = rows(await reader.read("d1.schema.inspect", target));
  const objects = rows(answer?.["results"]);
  if (objects.length >= 2000) throw new ConnectorError("response_too_large", "the schema is cut");

  const problems: string[] = [];
  const notes = [
    "defaults, constraints, foreign keys and the columns of present indexes are not known here",
  ];
  let differences: string[];
  const kinds = statements.map(classify);
  const copy = new DatabaseSync(":memory:");
  try {
    copySchema(copy, objects);
    const before = describe(copy);
    for (const [i, statement] of statements.entries()) {
      const kind = kinds[i];
      if (kind === "refused") {
        problems.push(`statement ${i + 1} is of a kind that is not allowed`);
        if (i + 1 < statements.length) notes.push("the dry run did not reach later statements");
        break;
      }
      if (kind !== "schema" && kind !== "destructive_schema") continue;
      if (/\bUNIQUE INDEX\b/i.test(statement)) {
        notes.push(`statement ${i + 1} fails if present rows are not unique`);
      }
      try {
        copy.exec(statement);
      } catch {
        problems.push(`statement ${i + 1} fails on a copy of the schema`);
        if (i + 1 < statements.length) notes.push("the dry run did not reach later statements");
        break;
      }
    }
    const after = describe(copy);
    const all = compare(before, after);
    if (all.some((one) => one.length > MAX_DIFFERENCE)) {
      problems.push("a changed name or type is too long to be reviewed");
    }
    differences = all.map((one) => one.slice(0, MAX_DIFFERENCE));
    for (const [key, facts] of after) {
      const table = `table ${key.slice("column ".length).split(".")[0] ?? ""}`;
      const isNew = key.startsWith("column ") && !before.has(key) && before.has(table);
      if (isNew && facts.includes("NOT NULL") && !facts.includes("default")) {
        problems.push("a new column is NOT NULL without a default, which fails if there are rows");
      }
    }
  } finally {
    copy.close();
  }

  const restore = await restoreState(target, restoreTest, { reader, now });
  const isDestructive = kinds.some((kind) => kind.startsWith("destructive"));
  if (restore === "unavailable") problems.push("the provider offers no point to restore to");
  if (isDestructive && restore === "unproven") {
    problems.push("it removes or rewrites something, and no recent test restore is known");
  }
  const dataStatements = kinds.filter((kind) => kind.endsWith("data")).length;
  if (dataStatements > 0) {
    notes.push("statements that change rows were not run");
    notes.push("an INSERT also replaces rows if its table was made with ON CONFLICT REPLACE");
  }
  // The grant or the policy may have changed while the provider was read.
  const { policyRevision, grantRevision } = await planner.authorize(context, target);
  if (policyRevision !== decision.policyRevision || grantRevision !== decision.grantRevision) {
    throw new ConnectorError("policy_denied", "the grant or policy changed during the dry run");
  }
  const report: Omit<MigrationReport, "digest"> = {
    ...{ schema: "D1MigrationDryRun", version: 2, projectKey: context.projectKey },
    ...{ operations: OPERATIONS, policyRevision, grantRevision },
    manifestDigest: planner.manifestDigest,
    evidenceClass: reader.observed ? "observed" : "synthetic",
    ...{ database: target, pending },
    schemaDigest: structuredDigest("d1-schema/v1", { objects }),
    ...{ differences, dataStatements, isDestructive, restore, problems, notes },
    inspectedAt: new Date(now).toISOString(),
    restoredAt: restore === "proven" ? (restoreTest?.restoredAt ?? null) : null,
    alternative: isDestructive
      ? "add the new shape first, copy rows, move all readers, and remove the old one later"
      : "correct a mistake with another migration; do not restore an older backup over new rows",
    isEligible: problems.length === 0,
  };
  const whole = { ...report, digest: reportDigest(report) };
  if (Buffer.byteLength(canonicalize(whole)) > MAX_DOCUMENT_BYTES) {
    throw new ConnectorError("response_too_large", "the report is too large; split the migration");
  }
  // Whoever gets it can read it back.
  return parseMigrationReport(whole);
}

async function restoreState(
  target: ResourceRef,
  test: RestoreTest | null,
  { reader, now }: { readonly reader: Pick<Reader, "read">; readonly now: number },
): Promise<MigrationReport["restore"]> {
  try {
    const { bookmark } = row(await reader.read("d1.bookmark.get", target));
    if (typeof bookmark !== "string" || bookmark === "") return "unavailable";
  } catch {
    return "unavailable";
  }
  if (test === null) return "unproven";
  const age = now - Date.parse(test.restoredAt);
  const isSameDatabase = refKey(test.database) === refKey(target);
  const isRecent = age >= 0 && age <= RESTORE_TEST_DAYS * DAY * 1000;
  return isSameDatabase && isRecent ? "proven" : "unproven";
}
