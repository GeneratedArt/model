/** The whole inventory through the real transport, manifest and cursors. Only HTTP is synthetic. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ActivityEvent, HttpPort, HttpRequest } from "@generatedart/cloudflare";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport } from "@generatedart/cloudflare/core/transport";
import { listZones } from "@generatedart/cloudflare/inventory/accounts";
import type { InventoryHost } from "@generatedart/cloudflare/inventory/graph";
import { inspectApiSecurity } from "@generatedart/cloudflare/inventory/network";
import { inspectR2Bucket } from "@generatedart/cloudflare/inventory/storage";
import { ACCOUNT, baseRows, context, type Page, row, source, ZONE } from "../graph/support.ts";
import { A, world } from "./world.ts";

function live(rows = baseRows()) {
  const w = world(source(), rows);
  const { directory, authorizer, clock, cursors, client } = w.host;
  const sent: HttpRequest[] = [];
  const events: ActivityEvent[] = [];
  const http: HttpPort = {
    synthetic: true,
    send: (request) => {
      sent.push(request);
      const url = new URL(request.url);
      const script = client.answers.get(url.pathname.replace("/client/v4", ""));
      const size = Number(url.searchParams.get("per_page") ?? 0);
      const number = Number(url.searchParams.get("page") ?? 1);
      const cursor = url.searchParams.get("cursor");
      const page: Page | undefined = Array.isArray(script)
        ? script[cursor === null ? 0 : Number(cursor)]
        : undefined;
      let body: string;
      let status = 200;
      if (url.hostname.includes("r2.cloudflarestorage")) {
        body =
          "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>captures/a.png</Key>" +
          "<Size>7</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>";
      } else if (page === undefined || "error" in page) {
        status = page === undefined ? 404 : 403;
        body = JSON.stringify({ success: false, errors: [{ code: 10_000 }], result: null });
      } else {
        // Numbered pages, whether the items are the result or in a field of it.
        const slice = (all: unknown): unknown =>
          Array.isArray(all) && url.searchParams.has("page")
            ? all.slice((number - 1) * size, number * size)
            : all;
        const all = page.result;
        const result: unknown = Array.isArray(all)
          ? slice(all)
          : Object.fromEntries(Object.entries(all as object).map(([k, v]) => [k, slice(v)]));
        const total = Array.isArray(all) ? { result_info: { total_count: all.length } } : {};
        body = JSON.stringify({ success: true, errors: [], messages: [], result, ...total });
      }
      return Promise.resolve({
        status,
        headers: { "cf-ray": `ray-${sent.length}` },
        body: (async function* () {
          yield Buffer.from(body);
        })(),
      });
    },
  };
  const transport = new CloudflareTransport({
    ...{ manifest: MANIFEST, http, directory, authorizer, clock },
    broker: {
      acquire: () =>
        Promise.resolve({
          generation: "g1",
          revoked: new AbortController().signal,
          sign: () => Promise.resolve({ authorization: "synthetic" }),
        }),
    },
    audit: {
      append: (event) => {
        events.push(event);
        return Promise.resolve({ eventId: `e${events.length}`, digest: "sha256:0" });
      },
    },
  });
  const operations = new Map(MANIFEST.list().map(({ descriptor: d }) => [d.id, d]));
  const host: InventoryHost = {
    client: transport,
    directory,
    authorizer,
    clock,
    cursors,
    operations,
  };
  return { ...w, host, fixture: w.host, sent, events };
}

describe("through the transport", () => {
  it("reads and reconciles the synthetic project", async () => {
    const w = live();
    await w.inventory.refresh(w.host, context());
    const o = await w.tools.compareInventory.run(w.host, context(), { baselineRef: "source" });
    assert.equal(o.status, "ok", JSON.stringify(o));
    const { match, ...others } = o.data.counts;
    assert.ok(match >= 27);
    assert.deepEqual([others.mismatch, others.missing, others.orphaned], [0, 0, 0]);
    assert.ok(w.sent.every((r) => r.method === "GET"));
    assert.equal(w.events.filter((e) => e.kind === "result").length, w.events.length / 2);
    assert.ok(!JSON.stringify(o).includes(ACCOUNT));
  });

  it("follows the transport's pages past other people's zones", async () => {
    const id = (n: number) => `3${String(n).padStart(31, "0")}`;
    const w = live([...baseRows(), row("zone", "far", id(130)), row("zone", "gone", id(999))]);
    const zones = Array.from({ length: 150 }, (_, i) => ({
      ...{ id: id(i), name: `z${i}.example.test`, account: { id: ACCOUNT }, status: "active" },
    }));
    w.fixture.client.answers.set("/zones", [{ result: zones }]);
    const o = await listZones.run(w.host, context(), { accountAlias: "main" });
    assert.deepEqual(
      o.data?.map((z) => z.ref.alias),
      ["far"],
    );
    assert.deepEqual(o.provenance.coverage.missing, [
      "zone/gone: not in the provider's list",
      "zone/site-zone: not in the provider's list",
    ]);
    assert.equal(o.provenance.requests, w.sent.length);
  });

  it("pages through saved endpoints in smaller steps than the provider allows", async () => {
    const w = live();
    const zone = `/zones/${ZONE}/api_gateway`;
    const endpoints = Array.from({ length: 7 }, (_, i) => ({
      ...{ method: "GET", host: "api.example.test", endpoint: `/v${i}` },
    }));
    w.fixture.client.answers.set(`${zone}/operations`, [{ result: endpoints }]);
    w.fixture.client.answers.set(`${zone}/configuration`, [
      { result: { auth_id_characteristics: [] } },
    ]);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let calls = 0; calls < 5; calls++) {
      const asked = { zoneAlias: "site-zone", limit: 3, ...(cursor === null ? {} : { cursor }) };
      const o = await inspectApiSecurity.run(w.host, context(), asked);
      assert.equal(o.status, "ok", JSON.stringify(o.error ?? o.provenance.coverage));
      seen.push(...(o.data.endpoints ?? []).map((e) => e.path));
      cursor = o.nextCursor;
      if (cursor === null) break;
    }
    assert.deepEqual(
      seen,
      endpoints.map((e) => e.endpoint),
    );
  });

  it("counts objects of a granted folder through the S3 listing", async () => {
    const rows = baseRows().map((r) =>
      r.ref.alias === "assets" ? { ...r, more: { object_prefixes: "captures/" } } : r,
    );
    const w = live(rows);
    w.fixture.client.answers.set(`${A}/r2/buckets/demo-assets`, [
      { result: { name: "demo-assets" } },
    ]);
    const asked = { bucketAlias: "assets", prefix: "captures/" };
    const o = await inspectR2Bucket.run(w.host, context(), asked);
    assert.deepEqual(o.data?.objects, { count: 1, bytes: 7, newest: "2026-01-01T00:00:00.000Z" });
  });
});
