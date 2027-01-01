import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { DriveIndex, SyntheticDrive, sync } from "../../../packages/ingest-drive/src/index.ts";
import { Journal, authority, type Event, type GrantRef, type Head } from "../src/journal.ts";
import { driveRights } from "../src/ports.ts";
import { buildSemanticIndex } from "../src/semantic.ts";

const AT = "2026-03-01T00:00:00.000Z";
const LATER = "2026-03-02T00:00:00.000Z";
const project = "original-semantic-fixture";

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "semantic-fixture-"));
  const file = join(dir, "current.sqlite");
  const journal = Journal.initialize(join(dir, "journal.sqlite"), project);
  let head: Head | null = journal.inspect().head;
  let time = AT;
  let index = new DriveIndex(file, () => new Date(time));
  const read = authority(journal, () => head);
  const drive = new SyntheticDrive(1);
  drive.put("root", null, "folder");
  for (const [id, text] of [
    ["public", "Stationary triangular lattice."],
    ["restricted", "Private synthetic oscillation marker."],
  ] as const) {
    drive.put(id, "root", "document", {
      sections: [{ kind: "text", tab: "Main", text }],
    });
  }
  const grants = new Map<string, GrantRef>();
  const append = (ref: GrantRef, status: Event["status"], expiry: string | null = null) => {
    head = journal.append({
      ...ref,
      version: 1,
      project,
      effectiveAt: time,
      epoch: (head?.epoch ?? 0) + 1,
      status,
      expiresAt: expiry,
    });
  };
  const lookup = (subject: string, revision: string, purpose: string) =>
    grants.get(`${subject}/${revision}/${purpose}`) ?? null;
  const grant = (subject: string, purpose: GrantRef["purpose"], expiry: string | null = null) => {
    const ref = {
      subject,
      revision: "1",
      purpose,
      scope: "research",
      decision: `allow-${purpose}`,
    };
    grants.set(`${subject}/1/${purpose}`, ref);
    append(ref, "granted", expiry);
    return ref;
  };
  grant("public", "index");
  const transform = grant("public", "transform", LATER);
  grant("restricted", "index");
  const rights = {
    decide: () => ({ outcome: "eligible" as const, validUntil: null, policyVersion: "fixture/1" }),
  };
  const limited = driveRights(rights, read, lookup);
  const importDrive = () =>
    sync(index, drive, { rights: limited, rootId: "root", now: () => time });
  await importDrive();
  t.after(() => {
    index.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const encoded: string[] = [];
  let admit = true;
  let onEncode: (text: string) => void = () => {};
  const build = () =>
    buildSemanticIndex({
      index,
      authority: read,
      lookup,
      rights,
      now: () => time,
      verifyLocal: (model, receipt) =>
        admit && model === "fixture-encoder" && receipt === sha256("fixture-receipt"),
      encoder: {
        model: "fixture-encoder",
        receipt: sha256("fixture-receipt"),
        dimensions: 2,
        async encode(text) {
          encoded.push(text);
          onEncode(text);
          return /lattice|pattern/u.test(text) ? [0.8, 0.6] : [0.6, -0.8];
        },
      },
    });
  return {
    build,
    encoded,
    transform,
    importDrive,
    drive,
    index: () => index,
    limited,
    setClock: () => {
      time = LATER;
    },
    disallowEncoder: () => {
      admit = false;
    },
    withdraw: () => append(transform, "withdrawn"),
    expireAuthority: () => {
      head = null;
    },
    onEncode: (f: (text: string) => void) => {
      onEncode = f;
    },
    backup: () => copyFileSync(file, join(dir, "backup.sqlite")),
    restore: () => {
      index.close();
      copyFileSync(join(dir, "backup.sqlite"), file);
      index = new DriveIndex(file, () => new Date(time));
    },
  };
}

test("semantic lookup retrieves a synthetic synonym without feeding restricted text to the encoder", async (t) => {
  const f = await setup(t);
  const semantic = await f.build();
  assert.deepEqual(
    f.index().search("pattern", { rights: f.limited, purpose: "index", at: AT }),
    [],
  );
  assert.deepEqual(f.encoded, ["Stationary triangular lattice."]);
  const [hit] = await semantic.search("pattern");
  assert.ok(hit);
  assert.equal(hit.fileId, "public");
  assert.equal(hit.revision, "1");
  assert.equal(hit.tab, "Main");
  assert.equal(hit.text, "Stationary triangular lattice.");
  f.disallowEncoder();
  await assert.rejects(semantic.search("pattern"), /semantic_index_unavailable/u);
  await assert.rejects(f.build(), /semantic_index_unavailable/u);
});

test("withdrawal during a query invalidates its vectors and cannot be undone by restoring old Drive bytes", async (t) => {
  const f = await setup(t);
  const prepared = await f.build();
  f.backup();
  f.onEncode((text) => {
    if (text === "pattern") f.withdraw();
  });
  await assert.rejects(prepared.search("pattern"), /semantic_index_unavailable/u);
  for (let restart = 0; restart < 2; restart++) {
    f.restore();
    const rebuilt = await f.build();
    assert.deepEqual(await rebuilt.search("pattern"), []);
  }
  assert.equal(f.encoded.length, 2);
  f.expireAuthority();
  await assert.rejects(f.build(), /revocation_checkpoint_unavailable/u);
});

test("transformation expiry prunes vectors and a provider revision invalidates the old generation", async (t) => {
  const f = await setup(t);
  const semantic = await f.build();
  f.setClock();
  assert.deepEqual(await semantic.search("pattern"), []);
  f.drive.edit("public", [{ kind: "text", tab: "Main", text: "Revised geometry." }]);
  await f.importDrive();
  await assert.rejects(semantic.search("pattern"), /semantic_index_unavailable/u);
});
