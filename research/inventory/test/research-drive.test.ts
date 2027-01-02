import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Grant, Purpose, RightsGraph } from "../../../governance/rights/src/index.ts";
import {
  appendWitnessed,
  Checkpoint,
} from "../../../governance/revocation-replay/src/checkpoint.ts";
import {
  authority,
  Journal,
  type Event,
} from "../../../governance/revocation-replay/src/journal.ts";
import {
  DriveIndex,
  SyntheticDrive,
  type DriveFile,
} from "../../../packages/ingest-drive/src/index.ts";
import { collectDriveObservation, type InventoryRecipe } from "../src/drive-observation.ts";
import { driveProfile, readPrivateText } from "../src/drive-profile.ts";
import { publicSummary, reconcile } from "../src/reconcile.ts";
import { researchRights, type ResearchBinding } from "../src/research-rights.ts";
import { researchWorkspace } from "../src/research-workspace.ts";

const now = () => "2026-03-01T00:00:00.000Z";
const rootId = "synthetic-root";
const project = "synthetic-project";
const sample = "An original spectral lattice study.";
const dimensions = ["index", "store", "cite", "evaluate"] as const;
const allowed = () =>
  ({ outcome: "eligible", policyVersion: "fixture", validUntil: null }) as const;

function graph(fileIds: string[]): RightsGraph {
  const permits: Purpose[] = [...dimensions];
  return {
    schemaVersion: "rights-graph/1",
    graphId: "synthetic-rights",
    edges: [],
    events: [],
    nodes: fileIds.map((id) => ({ id, material: "synthetic", kind: "dataset" })),
    grants: fileIds.map((id): Grant => ({
      id: `policy-${id}`,
      subject: id,
      basis: { type: "agreement" },
      recordedBy: "author",
      permits,
      prohibits: ["training"],
      evidence: [
        {
          ref: "synthetic:agreement",
          digest: `sha256:${"a".repeat(64)}`,
          verification: "verified",
          verifiedBy: "reviewer",
          verifiedAt: now(),
        },
      ],
      validFrom: now(),
      expiresAt: null,
      attribution: { required: false },
      aiDisclosure: { required: false },
      retention: { daysAfterEnd: 0 },
    })),
  };
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "research-drive-"));
  const indexFile = join(dir, "cache", "drive.sqlite");
  const journalFile = join(dir, "authority", "journal.sqlite");
  const checkpoint = new Checkpoint(join(dir, "trusted"));
  const journal = Journal.initialize(journalFile, project);
  checkpoint.initialize(journal.inspect().head);
  let index = new DriveIndex(indexFile, () => new Date(now()));
  let epoch = 0;
  const provider = new SyntheticDrive(1);
  provider.put(rootId, null, "folder");
  provider.put("nested", rootId, "folder");
  provider.put("other-root", null, "folder");
  for (const id of ["first", "peer"])
    provider.put(id, "nested", "document", {
      title: "Synthetic duplicate title",
      sections: [{ kind: "text", tab: "Study", text: sample }],
    });
  const append = (subject: string, purpose: Purpose, status: Event["status"], decision: string) => {
    appendWitnessed(journal, checkpoint, {
      version: 1,
      project,
      scope: rootId,
      epoch: ++epoch,
      subject,
      revision: "1",
      status,
      purpose,
      decision,
      effectiveAt: now(),
      expiresAt: null,
    });
  };
  const bindings: ResearchBinding[] = ["first", "peer"].map((fileId) => ({
    fileId,
    revision: "1",
    rightsNode: fileId,
    topic: "graphics",
    decisions: Object.fromEntries(dimensions.map((purpose) => [purpose, `${fileId}-${purpose}`])),
  }));
  for (const binding of bindings)
    for (const purpose of dimensions) {
      const decision = binding.decisions[purpose];
      assert.ok(decision);
      append(binding.fileId, purpose, "granted", decision);
    }
  const open = (sources = bindings) => {
    const current = authority(journal, () => checkpoint.read());
    const access = researchRights({
      graph: graph(["first", "peer"]),
      authority: current,
      scope: rootId,
      bindings: sources,
    });
    return researchWorkspace({ rootId, project, authority: current, access, index, provider, now });
  };
  t.after(() => {
    index.close();
    journal.close();
    rmSync(dir, { force: true, recursive: true });
  });
  return {
    provider,
    open,
    append,
    bindings,
    backup: () => copyFileSync(indexFile, join(dir, "older.sqlite")),
    restore: () => {
      index.close();
      copyFileSync(join(dir, "older.sqlite"), indexFile);
      index = new DriveIndex(indexFile, () => new Date(now()));
    },
    rebuild: () => {
      index.close();
      rmSync(indexFile);
      index = new DriveIndex(indexFile, () => new Date(now()));
    },
    loseCheckpoint: () => rmSync(join(dir, "trusted", "revocation-head.json")),
  };
}

test("withdrawal cannot expose an old Drive hit after two restores, and its independent peer remains eligible", async (t) => {
  const fixture = setup(t);
  const workspace = fixture.open();
  const first = await workspace.query("spectral lattice");
  assert.equal(first.receipt.evidenceClass, "synthetic");
  assert.equal(first.hits.length, 1);
  const hit = first.hits[0];
  assert.ok(hit);
  assert.equal(hit.topic, "graphics");
  assert.equal(hit.handle.citation.source.subject, "first");
  assert.equal(await workspace.read(hit.handle), sample);
  assert.equal((await workspace.refresh()).counts.fetched, 0);
  fixture.backup();
  fixture.append("first", "index", "withdrawn", "withdraw-first");
  for (let restart = 0; restart < 2; restart++) {
    fixture.restore();
    const recovered = fixture.open();
    assert.equal(await recovered.read(hit.handle), null);
    const current = await recovered.query("spectral lattice");
    const alternate = current.hits[0];
    assert.ok(alternate);
    assert.equal(alternate.handle.citation.source.subject, "peer");
    assert.equal(await recovered.read(alternate.handle), sample);
  }
  fixture.rebuild();
  const rebuilt = fixture.open();
  assert.equal((await rebuilt.query("spectral")).hits[0]?.handle.citation.source.subject, "peer");
  assert.equal(await rebuilt.read(hit.handle), null);
  fixture.append("first", "index", "reauthorized", "new-index");
  const reauthorized = fixture.open(
    fixture.bindings.map((row) =>
      row.fileId === "first"
        ? { ...row, decisions: { ...row.decisions, index: "new-index" } }
        : row,
    ),
  );
  assert.equal(await reauthorized.read(hit.handle), null);
  assert.equal(
    (await reauthorized.query("spectral lattice")).hits[0]?.handle.indexGrant.decision,
    "new-index",
  );
  fixture.loseCheckpoint();
  assert.throws(fixture.open, /revocation_checkpoint_unavailable/u);
});

test("live cached reads refuse a moved ancestor and a withdrawal during ancestry validation", async (t) => {
  const fixture = setup(t);
  const workspace = fixture.open();
  const hit = (await workspace.query("spectral")).hits[0];
  assert.ok(hit);
  const get = fixture.provider.getFile.bind(fixture.provider);
  fixture.provider.getFile = async (id) => {
    const file = await get(id);
    if (id === rootId) fixture.append("first", "store", "withdrawn", "withdraw-store");
    return file;
  };
  assert.equal(await workspace.read(hit.handle), null);
  fixture.provider.getFile = get;
  const alternate = (await workspace.query("spectral")).hits[0];
  assert.ok(alternate);
  fixture.provider.move("nested", "other-root");
  assert.equal(await workspace.read(alternate.handle), null);
  assert.equal((await workspace.query("spectral")).hits.length, 0);
});

test("reads only authorized historical ranges and leaves an inaccessible register pending", async () => {
  const provider = new SyntheticDrive();
  provider.put(rootId, null, "folder");
  provider.put("table", rootId, "spreadsheet");
  provider.put("register", rootId, "spreadsheet");
  provider.put("ci-notes", rootId, "document", {
    sections: [{ kind: "text", tab: "Priorities", text: "CI-01 CI-02" }],
  });
  const listing = {
    rootId,
    observedAt: now(),
    complete: true,
    inaccessible: [],
    files: [
      { fileId: "table", kind: "spreadsheet" as const },
      { fileId: "register", kind: "spreadsheet" as const },
      { fileId: "ci-notes", kind: "document" as const },
    ].map((file) => ({
      ...file,
      title: "Original fixture",
      ancestry: [rootId],
      modifiedAt: now(),
      revision: "1",
      digest: null,
    })),
  };
  const recipe: InventoryRecipe = {
    catalogue: { fileId: "table", tab: "Catalogue" },
    aiModels: { fileId: "table", tab: "AI models" },
    priorities: [
      { kind: "column", fileId: "table", tab: "Current priorities", range: "A1:A2" },
      { kind: "document", fileId: "ci-notes", tab: "Priorities" },
    ],
    register: { historicalIds: { fileId: "register", tab: "Legacy register", range: "A1:A1" } },
  };
  const operations: string[] = [];
  const p = Object.assign(provider, {
    async readInventoryColumn(
      file: DriveFile,
      tab: string,
      range: string,
      current: (next: DriveFile) => Promise<boolean>,
    ) {
      assert.equal(await current(file), true);
      operations.push(`${tab}!${range}`);
      return {
        fileId: file.fileId,
        revision: file.revision,
        cells:
          tab === "Current priorities"
            ? ["CI-01", "CI-03"]
            : Array.from(
                { length: tab === "Catalogue" ? 174 : tab === "AI models" ? 250 : 1 },
                (_, i) => (i === 0 ? "Original cell" : null),
              ),
      };
    },
  });
  provider.deny("register");
  const observation = await collectDriveObservation(p, listing, recipe, { decide: allowed }, now);
  const { inventory } = reconcile(null, observation);
  assert.deepEqual(operations, [
    "Catalogue!B6:B179",
    "AI models!B8:B257",
    "Current priorities!A1:A2",
  ]);
  assert.equal(inventory.register, "PENDING_REGISTER_LOOKUP");
  assert.equal(observation.register.state, "access_denied");
  assert.equal(inventory.series[1]?.source?.revision, "1");
  assert.ok(inventory.unresolved.some((item) => item.code === "series_sources_disagree"));
  const summary = JSON.stringify(publicSummary(inventory));
  assert.ok(!summary.includes("ci-notes") && !summary.includes("Original cell"));
  assert.equal(reconcile(inventory, observation).changes.added.length, 0);
  provider.allow("register");
  const current = await collectDriveObservation(p, listing, recipe, { decide: allowed }, now);
  const located = reconcile(inventory, current).inventory;
  assert.equal(located.register, "LOCATED");
  assert.deepEqual(located.registerSource, { fileId: "register", revision: "1" });
  assert.ok(!JSON.stringify(publicSummary(located)).includes('"registerSource"'));
});

test("private credentials and authority paths are enforced before any provider request", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "drive-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentialFile = join(dir, "token");
  writeFileSync(credentialFile, "synthetic-token", { mode: 0o600 });
  assert.equal(readPrivateText(credentialFile, 30, "credential_unavailable"), "synthetic-token");
  chmodSync(credentialFile, 0o644);
  assert.throws(
    () => readPrivateText(credentialFile, 30, "credential_unavailable"),
    /credential_unavailable/u,
  );
  const profile = {
    version: 1,
    project,
    rootId,
    credentialFile,
    indexDirectory: join(dir, "index"),
    journalFile: join(dir, "journal", "authority.sqlite"),
    checkpointDirectory: join(dir, "witness"),
    rightsGraphFile: join(dir, "graph"),
    bindingsFile: join(dir, "bindings"),
  };
  assert.equal(driveProfile(profile).rootId, rootId);
  assert.throws(
    () => driveProfile({ ...profile, checkpointDirectory: join(dir, "index", "witness") }),
    /drive_authority_must_be_separate/u,
  );
});
