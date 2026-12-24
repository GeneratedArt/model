import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { ConnectorError, type ErrorCode, type ResourceRef } from "@generatedart/cloudflare";
import { fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import {
  dryRunMigration,
  splitSql,
  type MigrationFile,
  type RestoreTest,
} from "@generatedart/cloudflare/change/storage";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const database = fixtureRef({ kind: "d1_database", alias: "catalogue" });
const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);
const column = (name: string, type: string, key = 0) => ({
  ...{ object: "works", kind: "table", parent: "works" },
  ...{ column_name: name, column_type: type, primary_key: key },
});
const SCHEMA = [
  ...[column("id", "INTEGER", 1), column("title", "TEXT")],
  { object: "by_title", kind: "index", parent: "works", column_name: null },
];
const PROOF: RestoreTest = {
  ...{ database, evidenceRef: "evd_1", restoredAt: "2026-01-08T00:00:00.000Z" },
};

const files = new Map<string, Uint8Array>();
const file = (name: string, sql: string): MigrationFile => {
  const digest = sha256(sql);
  files.set(digest, Buffer.from(sql));
  return { name, digest };
};
const FIRST = file("0001_start.sql", "CREATE TABLE works (id INTEGER PRIMARY KEY, title TEXT);");
const store = { get: (digest: string) => files.get(digest) ?? Buffer.from("other") };

const asked: string[] = [];
const run = (
  sql: string,
  options: { bookmark?: unknown; restoreTest?: RestoreTest | null; schema?: object[] } = {},
) => {
  const read = (operation: string, target: ResourceRef) => {
    asked.push(`${operation} ${target.alias}`);
    if (operation === "d1.schema.inspect") {
      return Promise.resolve([{ results: options.schema ?? SCHEMA }]);
    }
    const { bookmark = "canary-bookmark" } = options;
    return bookmark instanceof Error ? Promise.reject(bookmark) : Promise.resolve({ bookmark });
  };
  const input = {
    ...{ database, files: [FIRST, file("0002_next.sql", sql)], applied: [FIRST] },
    restoreTest: options.restoreTest ?? null,
  };
  return dryRunMigration(input, { reader: { read }, store, now: NOW });
};

void test("a migration that adds something is described and eligible", async () => {
  const report = await run(
    "-- a comment; with a semicolon\nALTER TABLE works ADD COLUMN year INTEGER;\n" +
      "CREATE TABLE tags (work_id INTEGER, tag TEXT DEFAULT 'a;b');\n" +
      "CREATE INDEX by_tag ON tags (tag); INSERT INTO tags VALUES (1, 'DROP TABLE works');",
  );
  assert.deepEqual(report.differences, [
    "+ column tags.tag TEXT with a default",
    "+ column tags.work_id INTEGER",
    "+ column works.year INTEGER",
    "+ index by_tag on tags",
    "+ table tags",
  ]);
  assert.deepEqual(
    [report.isEligible, report.isDestructive, report.restore, report.dataStatements],
    [true, false, "unproven", 1],
  );
  assert.deepEqual([Date.parse(report.inspectedAt), report.restoredAt], [NOW, null]);
  assert.ok(!JSON.stringify(report).includes("canary"));
  assert.ok(report.notes.some((note) => note.includes("ON CONFLICT REPLACE")));
  assert.deepEqual(
    new Set(asked),
    new Set(["d1.schema.inspect catalogue", "d1.bookmark.get catalogue"]),
  );
  const again = await run("CREATE TABLE other (id INTEGER)");
  assert.notEqual(again.digest, report.digest);
  assert.equal(again.schemaDigest, report.schemaDigest);
});

void test("a migration that removes something needs a recent test restore", async () => {
  const drop = "ALTER TABLE works DROP COLUMN title";
  const cases: [string, RestoreTest | null, unknown, boolean, string][] = [
    ["none", null, "x", false, "unproven"],
    ["proven", PROOF, "x", true, "proven"],
    ["too old", { ...PROOF, restoredAt: "2026-01-02T00:00:00.000Z" }, "x", false, "unproven"],
    ["future", { ...PROOF, restoredAt: "2026-01-11T00:00:00.000Z" }, "x", false, "unproven"],
    ["not a time", { ...PROOF, restoredAt: "yesterday" }, "x", false, "unproven"],
    ["other database", { ...PROOF, database: { ...database, alias: "b" } }, "x", false, "unproven"],
    ["no restore point", PROOF, null, false, "unavailable"],
    ["provider fails", PROOF, new Error("canary"), false, "unavailable"],
  ];
  for (const [name, restoreTest, bookmark, isEligible, restore] of cases) {
    const report = await run(drop, { restoreTest, bookmark });
    assert.equal(report.restoredAt, restore === "proven" ? PROOF.restoredAt : null, name);
    assert.deepEqual([report.isEligible, report.restore], [isEligible, restore], name);
    assert.deepEqual(report.differences, ["- column works.title TEXT"], name);
    assert.match(report.alternative, /remove the old one later/);
  }
  for (const sql of [
    ...["DROP TABLE works", "DELETE FROM works", "UPDATE works SET title = ''"],
    ...['ALTER TABLE "works" RENAME TO w', "REPLACE INTO works VALUES (1, '')"],
    ...['ALTER TABLE "main"."works" DROP COLUMN title', "ALTER TABLE main . works DROP title"],
    ...["ALTER TABLE/**/[main].`works`\nRENAME COLUMN title TO t", 'DROP TABLE "main"."works"'],
    "INSERT INTO works VALUES (1, '') ON CONFLICT (id) DO UPDATE SET title = ''",
    ...["INSERT INTO works SELECT 1, '' WHERE true ON CONFLICT DO\nUPDATE SET title = 'x'"],
    "INSERT OR REPLACE INTO works VALUES (1, '')",
  ]) {
    const report = await run(sql);
    assert.deepEqual([report.isDestructive, report.isEligible], [true, false], sql);
  }
  for (const sql of [
    "INSERT OR IGNORE INTO works VALUES (1, 'DO UPDATE')",
    "INSERT OR ROLLBACK INTO works VALUES (1, '')",
    "INSERT INTO works VALUES (1, '') ON CONFLICT DO NOTHING",
    'ALTER TABLE "main"."works" ADD COLUMN "DROP" TEXT',
  ]) {
    const report = await run(sql);
    assert.deepEqual([report.isDestructive, report.isEligible], [false, true], sql);
  }
});

void test("statements that are not known are never run", async () => {
  for (const sql of [
    "ATTACH DATABASE '/tmp/canary.db' AS x",
    "PRAGMA writable_schema = 1",
    "VACUUM INTO '/tmp/canary.db'",
    "CREATE TRIGGER t AFTER INSERT ON works BEGIN SELECT 1; END",
    "CREATE TABLE copy AS SELECT * FROM works",
    "CREATE TABLE copy AS WITH RECURSIVE a(b) AS (SELECT 1 UNION ALL SELECT b FROM a) SELECT * FROM a",
    "CREATE VIRTUAL TABLE v USING fts5(x)",
    "CREATE TEMP TABLE t (x)",
    "SELECT 1",
    "WITH a AS (SELECT 1) DELETE FROM works",
    "WITH a AS (SELECT 1) INSERT INTO works SELECT 1, ''",
    "CREATE TABLE t (id INTEGER PRIMARY KEY ON CONFLICT REPLACE)",
    "/* CREATE TABLE */ PRAGMA user_version = 1",
  ]) {
    const report = await run(sql, { restoreTest: PROOF });
    assert.equal(report.isEligible, false, sql);
    assert.match(report.problems[0] ?? "", /kind that is not allowed/, sql);
  }
});

void test("a migration that fails on the present schema is not eligible", async () => {
  for (const [sql, problem] of [
    ["ALTER TABLE missing ADD COLUMN a TEXT", /statement 1 fails/],
    ["CREATE TABLE works (id INTEGER)", /statement 1 fails/],
    ["CREATE INDEX by_title ON works (title)", /statement 1 fails/],
    ["ALTER TABLE works ADD COLUMN a TEXT NOT NULL", /NOT NULL|fails/],
  ] as const) {
    const report = await run(sql);
    assert.equal(report.isEligible, false, sql);
    assert.match(report.problems.join(), problem, sql);
  }
  // These only fail if the table has rows.
  for (const definition of [
    ...["TEXT DEFAULT CURRENT_TIMESTAMP", "TEXT DEFAULT (datetime('now'))"],
    ...["TEXT NOT NULL DEFAULT NULL", "INTEGER REFERENCES works (id) DEFAULT 1"],
    "INTEGER DEFAULT 1 CHECK (a > 5)",
  ]) {
    const report = await run(`ALTER TABLE works ADD COLUMN a ${definition}`);
    assert.equal(report.isEligible, false, definition);
    assert.match(report.problems.join(), /statement 1 fails/, definition);
  }
  const filled = await run("ALTER TABLE works ADD COLUMN a TEXT NOT NULL DEFAULT ''");
  assert.deepEqual([filled.isEligible, filled.problems], [true, []]);
  const unique = await run("CREATE UNIQUE INDEX one_title ON works (title)");
  assert.ok(unique.notes.some((note) => note.includes("not unique")));
  const generated = "CREATE TABLE sums (a INTEGER, b INTEGER GENERATED ALWAYS AS (a + 1))";
  assert.equal((await run(generated)).isEligible, true);
  const odd = [{ ...column('a"b', "TEXT; DROP"), object: 'x"y', parent: 'x"y' }];
  assert.equal((await run("CREATE TABLE z (a)", { schema: odd })).isEligible, true);
});

void test("only the reviewed files in the reviewed order are looked at", async () => {
  const next = file("0002_next.sql", "CREATE TABLE a (b)");
  const reader = { read: () => Promise.reject(new Error("must not be asked")) };
  const base = { database, files: [FIRST, next], applied: [FIRST], restoreTest: null };
  const changed = { ...FIRST, digest: sha256("changed") };
  const huge = file("0002_next.sql", `CREATE TABLE a (b); -- ${"x".repeat(100_000)}`);
  const many = file("0002_next.sql", "CREATE TABLE a (b);".repeat(201));
  const cases: [string, Partial<typeof base>, ErrorCode][] = [
    ["an applied one changed", { applied: [changed] }, "conflict"],
    ["another was applied", { applied: [next] }, "conflict"],
    ["more applied than known", { files: [FIRST], applied: [FIRST, next] }, "conflict"],
    ["nothing pending", { applied: [FIRST, next] }, "invalid_request"],
    ["wrong order", { files: [next, FIRST], applied: [] }, "invalid_request"],
    ["same number", { files: [FIRST, { ...next, name: "0001_b.sql" }] }, "invalid_request"],
    ["odd name", { files: [FIRST, { ...next, name: "../0002_a.sql" }] }, "invalid_request"],
    ["other bytes", { files: [FIRST, { ...next, digest: sha256("x") }] }, "plan_mismatch"],
    ["too large", { files: [FIRST, huge] }, "invalid_request"],
    ["too many statements", { files: [FIRST, many] }, "invalid_request"],
  ];
  for (const [name, change, expected] of cases) {
    await assert.rejects(
      dryRunMigration({ ...base, ...change }, { reader, store, now: NOW }),
      code(expected),
      name,
    );
  }
});

void test("SQL is split where statements end", () => {
  assert.deepEqual(splitSql("a ';' b; \"x;y\" /* ; */ `;` [;] ;; -- ;\n c"), [
    ...["a ';' b", '"x;y"   `;` [;]', "c"],
  ]);
});
