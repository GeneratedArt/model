import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalize } from "@generatedart/contracts";
import { MANIFEST, OperationManifest } from "../../../src/core/operations/index.ts";
import { CloudflareTransport } from "../../../src/core/transport/index.ts";
import { listWorkerBuilds } from "../../../src/inventory/workers/index.ts";
import { publicSuite } from "../../../src/qualification/bench/index.ts";
import { pick } from "../../../src/qualification/bench/pick.ts";
import { CONNECTOR, Desk } from "../../../src/qualification/bench/subject.ts";

const id = "workers.builds.list";
const reviewed = MANIFEST.list().find(({ descriptor }) => descriptor.id === id);
assert.ok(reviewed?.descriptor.disabledReason);
const fixture = new OperationManifest([
  {
    ...reviewed,
    descriptor: {
      ...reviewed.descriptor,
      disabledReason: null,
      permissionCandidates: ["Workers CI Read"],
      sourceRevision: "0".repeat(40),
    },
  },
]);

// The public runner never receives this manifest. This test exercises the same inputs over a
// separately scoped synthetic contract while production permission evidence remains unresolved.
test("isolated Builds manifest retrieves the 26 provider builds at each public page size", async (t) => {
  const cases = publicSuite().cases.filter(
    ({ tool, as }) => tool === listWorkerBuilds.name && as !== "refusal",
  );
  assert.equal(cases.length, 7);
  for (const one of cases) {
    await t.test(one.id, async () => {
      const desk = new Desk(
        {
          ...CONNECTOR,
          build: (ports) => new CloudflareTransport({ ...ports, manifest: fixture }),
        },
        1,
      );
      const operations = new Map([[id, fixture.get(id).descriptor]]);
      const host = { ...desk.host, operations };
      const workerAlias = one.input["workerAlias"];
      assert.ok(typeof workerAlias === "string");
      const limit = one.input["limit"];
      let cursor: string | null = null;
      const found: unknown[] = [];
      for (let pages = 0; pages < 30; pages++) {
        const result = await listWorkerBuilds.run(host, desk.bench.context(), {
          workerAlias,
          ...(typeof limit === "number" ? { limit } : {}),
          ...(cursor === null ? {} : { cursor }),
        });
        assert.equal(result.status, "ok", JSON.stringify(result.error));
        assert.equal(result.provenance.evidenceClass, "synthetic");
        const rows = pick(result.data, one.pick);
        assert.ok(Array.isArray(rows));
        found.push(...rows);
        cursor = result.nextCursor;
        if (cursor === null) break;
      }
      assert.equal(cursor, null);
      const answer =
        one.as === "count"
          ? found.length
          : found.sort((a, b) => canonicalize(a).localeCompare(canonicalize(b)));
      assert.deepEqual(answer, one.expected);
      assert.ok(desk.bench.sent > 0);
      assert.ok(desk.bench.sound());
      assert.throws(() => MANIFEST.get(id), { code: "operation_disabled" });
      t.diagnostic(`${one.id} used ${desk.bench.sent} synthetic requests`);
    });
  }
});
