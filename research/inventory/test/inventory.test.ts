import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  fileRecordId,
  insideWorkTree,
  privateDir,
  publicSummary,
  reconcile,
  writePrivate,
  type Inventory,
  type InventoryInput,
  type InventoryRecord,
  type ObservedFile,
  type RangeRead,
} from "@generatedart/research-inventory";

const load = (): InventoryInput =>
  JSON.parse(
    readFileSync(new URL("../fixtures/synthetic-observation.json", import.meta.url), "utf8"),
  ) as InventoryInput;

const LATER = "2026-03-02T00:00:00.000Z";
const later = (input: InventoryInput, files = input.listing.files): InventoryInput => ({
  ...input,
  listing: { ...input.listing, observedAt: LATER, files },
});
const located = (input: InventoryInput): InventoryInput => ({
  ...input,
  register: {
    state: "read",
    fileId: "file-register",
    revision: "1",
    entries: [
      { historicalId: "GA-001", fileId: "file-plan", supersededBy: null },
      { historicalId: "GA-001-A", fileId: "file-plan", supersededBy: null },
      { historicalId: "GA-002", fileId: "file-sheet", supersededBy: null },
      { historicalId: "GA-003", fileId: "file-notes-a", supersededBy: "file-notes-b" },
      { historicalId: "GA-004", fileId: "file-notes-b", supersededBy: null },
      { historicalId: "GA-004", fileId: "file-plan", supersededBy: null },
      { historicalId: "GA-005", fileId: null, supersededBy: null },
    ],
  },
});
const file = (inv: Inventory, id: string): InventoryRecord => {
  const found = inv.records.find((r) => r.id === fileRecordId(id));
  assert.ok(found);
  return found;
};
const rows = (inv: Inventory): InventoryRecord[] => inv.records.filter((r) => r.kind === "row");
const withCells = (input: InventoryInput, read: RangeRead, range = "B6:B11"): InventoryInput => ({
  ...input,
  ranges: input.ranges.map((r, i) => (i === 0 ? { ...r, range, read } : r)),
});

describe("reconciliation", () => {
  it("gives every file and row provenance and a disposition", () => {
    const { inventory } = reconcile(null, load());
    assert.equal(inventory.records.length, 6 + 6);
    for (const r of inventory.records) {
      assert.ok(r.provenance.fileId);
      assert.ok(r.reason);
    }
    assert.equal(file(inventory, "file-plan-copy").disposition, "duplicate");
    assert.equal(file(inventory, "file-plan-copy").related, fileRecordId("file-plan"));
    assert.equal(file(inventory, "file-archive").reason, "access_denied");
  });

  it("adds nothing on a second run", () => {
    const first = reconcile(null, load());
    const second = reconcile(first.inventory, load());
    assert.deepEqual(second.changes, { added: [], changed: [], unchanged: 12 });
    assert.deepEqual(second.inventory, first.inventory);
  });

  it("does not treat a shared title as a duplicate", () => {
    const { inventory } = reconcile(null, load());
    assert.equal(file(inventory, "file-notes-a").disposition, "pending");
    assert.equal(file(inventory, "file-notes-b").disposition, "pending");
    assert.ok(inventory.unresolved.some((u) => u.code === "shared_title"));
  });

  it("counts blanks and repeated names separately", () => {
    const { inventory } = reconcile(null, load());
    const count = inventory.counts.find((c) => c.name === "techniques");
    assert.deepEqual(count?.observed, { rows: 6, filled: 5, blank: 1, distinct: 4 });
    assert.equal(count.result, "matched");
    assert.deepEqual(
      rows(inventory)
        .map((r) => `${r.provenance.cell ?? ""} ${r.disposition}`)
        .sort(),
      ["B10 duplicate", "B11 pending", "B6 pending", "B7 pending", "B8 excluded", "B9 pending"],
    );
  });

  it("keeps identity through a move and a rename", () => {
    const first = reconcile(null, load()).inventory;
    const files = load().listing.files.map((f): ObservedFile =>
      f.fileId === "file-notes-b"
        ? { ...f, title: "Archived notes", ancestry: ["synthetic-root", "synthetic-intelligence"] }
        : f,
    );
    const { inventory, changes } = reconcile(first, later(load(), files));
    assert.deepEqual(changes.added, []);
    assert.deepEqual(changes.changed, [fileRecordId("file-notes-b")]);
    assert.deepEqual(file(inventory, "file-notes-b").formerTitles, ["Weekly notes"]);
  });

  it("keeps row identity when a revised sheet gains and loses rows", () => {
    const first = reconcile(null, load()).inventory;
    const read: RangeRead = {
      state: "read",
      fileId: "file-sheet",
      revision: "13",
      cells: ["Perlin noise", "Value noise", "Rule 30", null, "value  noise", "L-system"],
    };
    const input = withCells(load(), read);
    const files = input.listing.files.map((file) =>
      file.fileId === read.fileId ? { ...file, revision: read.revision } : file,
    );
    const { inventory, changes } = reconcile(first, later(input, files));
    const names = changes.added.map((id) => inventory.records.find((r) => r.id === id)?.title);
    assert.deepEqual(
      names.filter((n) => n !== ""),
      ["Perlin noise"],
    );
    const koch = inventory.records.find((r) => r.title === "Koch curve");
    assert.equal(koch?.disposition, "superseded");
    assert.equal(koch.reason, "absent_in_newer_revision");
  });
});

describe("missing access", () => {
  it("is never recorded as an empty sheet", () => {
    const { inventory } = reconcile(null, load());
    const models = inventory.counts.find((c) => c.name === "models");
    assert.equal(models?.result, "not_verified");
    assert.equal(models.reason, "access_denied");
    assert.equal(models.observed, null);

    const empty = withCells(load(), {
      state: "read",
      fileId: "file-sheet",
      revision: "12",
      cells: [null, null, null, null, null, null],
    });
    const count = reconcile(null, empty).inventory.counts.find((c) => c.name === "techniques");
    assert.equal(count?.result, "mismatched");
    assert.equal(count.observed?.filled, 0);
  });

  it("keeps rows and files when access is later revoked", () => {
    const first = reconcile(null, load()).inventory;
    const input = withCells(load(), { state: "access_denied" });
    const { inventory } = reconcile(first, {
      ...input,
      listing: {
        ...input.listing,
        observedAt: LATER,
        complete: false,
        files: [],
        inaccessible: [{ fileId: "synthetic-root", reason: "access_denied" }],
      },
    });
    assert.equal(inventory.records.length, first.records.length);
    assert.ok(inventory.records.every((r) => r.access === "unreadable"));
    assert.equal(file(inventory, "file-plan").disposition, "pending");
    assert.equal(inventory.counts.find((c) => c.name === "document")?.result, "not_verified");
  });

  it("marks a file as gone only when the whole tree was read", () => {
    const first = reconcile(null, load()).inventory;
    const files = load().listing.files.filter((f) => f.fileId !== "file-notes-b");
    const gone = reconcile(first, later(load(), files)).inventory;
    assert.equal(file(gone, "file-notes-b").reason, "left_approved_tree");
    const partial = later(load(), files);
    const kept = reconcile(first, {
      ...partial,
      listing: { ...partial.listing, complete: false },
    }).inventory;
    assert.equal(file(kept, "file-notes-b").disposition, "pending");
  });

  it("rejects a read that drops blank rows and an older observation", () => {
    const short = withCells(load(), {
      state: "read",
      fileId: "file-sheet",
      revision: "12",
      cells: ["Rule 30"],
    });
    assert.throws(() => reconcile(null, short), /every row/);
    const newer = reconcile(null, later(load())).inventory;
    assert.throws(() => reconcile(newer, load()), /older/);
  });
});

describe("register", () => {
  it("records a pending lookup and accepts nothing without one", () => {
    const { inventory } = reconcile(null, load());
    assert.equal(inventory.register, "PENDING_REGISTER_LOOKUP");
    assert.ok(inventory.unresolved.some((u) => u.code === "PENDING_REGISTER_LOOKUP"));
    assert.ok(inventory.records.every((r) => r.disposition !== "accepted"));
  });

  it("maps aliases and supersession and leaves conflicts open", () => {
    const { inventory } = reconcile(null, located(load()));
    assert.deepEqual(file(inventory, "file-plan").historicalIds, ["GA-001", "GA-001-A", "GA-004"]);
    assert.equal(file(inventory, "file-plan").disposition, "accepted");
    assert.equal(file(inventory, "file-notes-a").disposition, "superseded");
    const codes = inventory.unresolved.map((u) => `${u.code} ${u.subject}`);
    assert.ok(codes.includes("historical_id_conflict GA-004"));
    assert.ok(codes.includes("historical_id_without_file GA-005"));
    assert.equal(rows(inventory).filter((r) => r.disposition === "accepted").length, 4);
  });
});

describe("numbered series", () => {
  it("compares each source separately", () => {
    const { inventory } = reconcile(null, load());
    const [priorities, staging] = inventory.series;
    assert.equal(priorities?.result, "matched");
    assert.equal(staging?.result, "mismatched");
    assert.deepEqual(staging.missing, ["CI-4", "CI-6"]);
    assert.deepEqual(staging.unexpected, ["CI-9"]);
    assert.deepEqual(staging.repeated, ["CI-3"]);
    const only = inventory.unresolved.filter((u) => u.code === "series_sources_disagree");
    assert.deepEqual(
      only.map((u) => u.subject),
      ["CI-4", "CI-6", "CI-9"],
    );
  });

  it("reports an unread source as not verified", () => {
    const input = load();
    const { inventory } = reconcile(null, {
      ...input,
      series: {
        ...input.series,
        sources: [{ name: "priorities", read: { state: "not_attempted" } }],
      },
    });
    assert.equal(inventory.series[0]?.result, "not_verified");
    assert.deepEqual(inventory.series[0].missing, []);
  });
});

describe("states", () => {
  const evidenceDigest = sha256("evidence");
  const say = (
    record: InventoryRecord,
    facet: InventoryInput["attestations"][number]["facet"],
    principal: string,
  ) => ({
    recordId: record.id,
    facet,
    value: "yes" as const,
    version: record.version,
    principal,
    evidenceDigest,
    at: LATER,
  });

  it("does not let one state imply another", () => {
    const plan = file(reconcile(null, located(load())).inventory, "file-plan");
    const { inventory } = reconcile(null, {
      ...located(load()),
      attestations: [say(plan, "indexed", "indexer"), say(plan, "approved", "owner")],
    });
    const { states } = file(inventory, "file-plan");
    assert.equal(states.indexed, "yes");
    assert.equal(states.rightsQualified, "unknown");
    assert.equal(states.approved, "unknown");
    assert.ok(inventory.unresolved.some((u) => u.code === "approval_not_effective"));
  });

  it("needs a second person to approve, and a revision makes statements stale", () => {
    const input = located(load());
    const plan = file(reconcile(null, input).inventory, "file-plan");
    const base = [say(plan, "verified", "ada"), say(plan, "rightsQualified", "counsel")];
    const run = (approver: string, files = input.listing.files) =>
      file(
        reconcile(null, {
          ...later(input, files),
          attestations: [...base, say(plan, "approved", approver)],
        }).inventory,
        "file-plan",
      ).states;
    assert.equal(run("ada").approved, "unknown");
    assert.equal(run("owner").approved, "yes");
    const revised = input.listing.files.map((f) =>
      f.fileId === "file-plan" ? { ...f, revision: "5", digest: sha256("new plan") } : f,
    );
    assert.equal(run("owner", revised).verified, "stale");
    assert.equal(run("owner", revised).approved, "stale");
  });
});

describe("privacy", () => {
  it("publishes totals without titles, identifiers or cells", () => {
    const text = JSON.stringify(publicSummary(reconcile(null, located(load())).inventory));
    for (const secret of ["file-", "inv_", "Lattice", "noise", "Weekly", "GA-0", "CI-"]) {
      assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), secret);
    }
  });

  it("publishes nothing it was given as a name or a status", () => {
    const secret = "Anna Private";
    const input = load();
    const odd = {
      ...input,
      ranges: input.ranges.map((r) => ({ ...r, name: secret, read: { state: secret } })),
      series: {
        ...input.series,
        sources: input.series.sources.map(() => ({ name: secret, read: { state: secret } })),
      },
    } as unknown as InventoryInput;
    const { inventory } = reconcile(null, odd);
    assert.ok(JSON.stringify(inventory).includes(secret));
    assert.ok(!JSON.stringify(publicSummary(inventory)).includes("Anna"));
    const at = { ...inventory, observedAt: secret };
    assert.equal(publicSummary(at).observedAt, null);
  });

  it("does not print private text when the input is not JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "inventory-"));
    try {
      writeFileSync(join(dir, "in.json"), "Anna Private wrote this");
      const cli = join(import.meta.dirname, "../src/cli.ts");
      const r = spawnSync("node", [cli, join(dir, "in.json"), join(dir, "stage")], {
        encoding: "utf8",
      });
      assert.equal(r.status, 1);
      assert.ok(!`${r.stdout}${r.stderr}`.includes("Anna"));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("wants an absolute private directory in the environment", () => {
    const before = process.env["GENERATEDART_HOME"];
    try {
      for (const home of ["", "relative/place"]) {
        process.env["GENERATEDART_HOME"] = home;
        assert.throws(() => privateDir(), /absolute path/);
      }
    } finally {
      if (before === undefined) delete process.env["GENERATEDART_HOME"];
      else process.env["GENERATEDART_HOME"] = before;
    }
  });

  it("refuses to stage inside a work tree and keeps files owner-only", () => {
    assert.ok(insideWorkTree(import.meta.dirname));
    assert.throws(() => privateDir(join(import.meta.dirname, "staging")), /work tree/);
    const dir = mkdtempSync(join(tmpdir(), "inventory-"));
    try {
      writePrivate(join(dir, "stage"), "inventory.json", "{}");
      assert.equal(statSync(join(dir, "stage")).mode & 0o777, 0o700);
      assert.equal(statSync(join(dir, "stage", "inventory.json")).mode & 0o777, 0o600);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("page reconciliation and source versions", () => {
  it("counts an identical retried page once and holds a conflicting observation", () => {
    const input = load();
    const sheet = input.listing.files.find((one) => one.fileId === "file-sheet")!;
    const original = reconcile(null, input);
    const duplicate = reconcile(null, {
      ...input,
      listing: { ...input.listing, files: [...input.listing.files, sheet] },
    });
    assert.deepEqual(duplicate, original);
    const conflicted = reconcile(
      original.inventory,
      later(input, [...input.listing.files, { ...sheet, revision: "r-conflict" }]),
    );
    assert.equal(file(conflicted.inventory, sheet.fileId).access, "unreadable");
    assert.equal(
      conflicted.inventory.counts.find((count) => count.name === "spreadsheet")?.result,
      "not_verified",
    );
    assert.ok(
      conflicted.inventory.unresolved.some(({ code }) => code === "inconsistent_page_observations"),
    );
  });

  it("keeps a row identity but changes the evidence version when its sheet revision changes", () => {
    const input = load();
    const original = reconcile(null, input).inventory;
    const read = input.ranges[0]!.read;
    assert.equal(read.state, "read");
    const newer = reconcile(
      original,
      withCells(
        later(
          input,
          input.listing.files.map((file) =>
            file.fileId === read.fileId ? { ...file, revision: "next" } : file,
          ),
        ),
        { ...read, revision: "next" },
      ),
    ).inventory;
    assert.deepEqual(
      rows(original).map((row) => row.id),
      rows(newer).map((row) => row.id),
    );
    assert.ok(
      rows(original).every(
        (row) => newer.records.find((other) => other.id === row.id)?.version !== row.version,
      ),
    );
  });
});

it("keeps stale worksheet bytes and observations from a denied ancestor outside current inventory", () => {
  const input = load();
  const first = reconcile(null, input).inventory;
  const read = input.ranges[0]!.read;
  assert.equal(read.state, "read");
  const stale = reconcile(first, withCells(later(input), { ...read, revision: "stale" })).inventory;
  assert.equal(stale.counts.find((count) => count.name === "techniques")?.observed, null);
  assert.ok(rows(stale).every((row) => row.access === "unreadable"));
  const denied = reconcile(first, {
    ...input,
    listing: {
      ...input.listing,
      inaccessible: [{ fileId: "synthetic-intelligence", reason: "access_denied" }],
    },
  }).inventory;
  assert.equal(denied.counts.find((count) => count.name === "techniques")?.reason, "access_denied");
  assert.ok(rows(denied).every((row) => row.access === "unreadable"));
  const narrow = withCells(later(input), { ...read, cells: ["Value noise"] }, "B6:B6");
  assert.equal(
    rows(reconcile(first, narrow).inventory).filter((row) => row.access === "gone").length,
    0,
  );
});
