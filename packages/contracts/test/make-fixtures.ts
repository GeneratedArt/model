// Regenerates the golden and invalid fixtures. Review the diff: a changed golden digest is
// a breaking contract change.
//   node packages/contracts/test/make-fixtures.ts
import { writeFileSync } from "node:fs";
import {
  canonicalize,
  computeRecordDigest,
  type EvidenceRecord,
  serializeJsonl,
} from "../src/index.ts";
import { claim, decision, golden, receipt, source, task } from "./builders.ts";

const dir = new URL("../fixtures/", import.meta.url);

/** Applies an unchecked edit and reseals, so only the intended rule can reject it. */
function forge(record: EvidenceRecord, edit: Record<string, unknown>): string {
  const body = { ...record, ...edit } as EvidenceRecord;
  return canonicalize({ ...body, digest: computeRecordDigest(body) });
}

const syntheticDocument = (revision: string) => ({
  kind: "document",
  provider: "synthetic",
  documentId: "example",
  revision,
  locator: { tab: null, range: null, startOffset: null, endOffset: null },
});

const canonicalSource = canonicalize(source());
const invalid: { name: string; code: string; path: string; line: string }[] = [
  {
    name: "source-unknown-property",
    code: "schema_violation",
    path: "",
    line: forge(source(), { note: "x" }),
  },
  {
    name: "source-invalid-id",
    code: "schema_violation",
    path: "/id",
    line: forge(source(), { id: "src_Bad ID" }),
  },
  {
    name: "source-future-version",
    code: "unsupported_version",
    path: "/schemaVersion",
    line: forge(source(), { schemaVersion: 2 }),
  },
  {
    name: "source-unknown-schema",
    code: "unknown_schema",
    path: "/schema",
    line: forge(source(), { schema: "Artwork" }),
  },
  {
    name: "source-branch-as-revision",
    code: "schema_violation",
    path: "/origin/subject/revision",
    line: forge(source(), {
      origin: {
        ...source().origin,
        subject: { repositoryId: 1, repository: "synthetic/example", revision: "main" },
      },
    }),
  },
  {
    name: "source-path-traversal",
    code: "semantic_violation",
    path: "/origin/locator/path",
    line: forge(source(), {
      origin: {
        ...source().origin,
        locator: { ...source().origin.locator, path: "src/../../secret" },
      },
    }),
  },
  {
    name: "source-changed-bytes",
    code: "digest_mismatch",
    path: "/digest",
    line: canonicalSource.replace("src/art.ts", "src/arx.ts"),
  },
  {
    name: "source-duplicate-key",
    code: "not_canonical",
    path: "",
    line: canonicalSource.replace("{", '{"id":"src_shadowed",'),
  },
  {
    name: "source-public-drive",
    code: "semantic_violation",
    path: "/classification",
    line: forge(source(), {
      origin: {
        kind: "document",
        provider: "drive",
        documentId: "synthetic",
        revision: "1",
        locator: { tab: null, range: null, startOffset: null, endOffset: null },
      },
    }),
  },
  {
    name: "source-synthetic-as-observed",
    code: "semantic_violation",
    path: "/provenance/evidenceClass",
    line: forge(source(), {
      origin: syntheticDocument("1"),
      provenance: { ...source().provenance, evidenceClass: "observed" },
    }),
  },
  {
    name: "source-moving-revision",
    code: "semantic_violation",
    path: "/origin/revision",
    line: forge(source(), { origin: syntheticDocument("latest") }),
  },
  {
    name: "source-content-outside-range",
    code: "semantic_violation",
    path: "/content/byteLength",
    line: forge(source(), {
      origin: {
        ...syntheticDocument("1"),
        locator: { tab: null, range: null, startOffset: 0, endOffset: 10 },
      },
    }),
  },
  {
    name: "claim-without-evidence",
    code: "semantic_violation",
    path: "/evidence",
    line: forge(claim(), { evidence: [] }),
  },
  {
    name: "claim-impossible-date",
    code: "semantic_violation",
    path: "/createdAt",
    line: forge(claim(), { createdAt: "2026-02-30T00:00:00.000Z" }),
  },
  {
    name: "task-writer-without-scope",
    code: "semantic_violation",
    path: "/fileScopes",
    line: forge(task(), { fileScopes: [] }),
  },
  {
    name: "task-self-dependency",
    code: "semantic_violation",
    path: "/dependsOn",
    line: forge(task(), { dependsOn: [task().id] }),
  },
  {
    name: "receipt-hidden-failure",
    code: "semantic_violation",
    path: "/outcome",
    line: forge(receipt(), { checks: [{ id: "unit", required: true, outcome: "missing" }] }),
  },
  {
    name: "receipt-unexplained-failure",
    code: "semantic_violation",
    path: "/reasonCode",
    line: forge(receipt(), { outcome: "fail" }),
  },
  {
    name: "decision-self-approval",
    code: "semantic_violation",
    path: "/decidedBy/id",
    line: forge(decision(), { decidedBy: { id: "writer-1", role: "verifier" } }),
  },
  {
    name: "decision-writer-approves",
    code: "semantic_violation",
    path: "/decidedBy/role",
    line: forge(decision(), { decidedBy: { id: "writer-2", role: "writer" } }),
  },
];

writeFileSync(new URL("valid/golden.jsonl", dir), serializeJsonl(golden()));
writeFileSync(new URL("invalid/cases.json", dir), `${JSON.stringify(invalid, null, 2)}\n`);
