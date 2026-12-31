import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { partial } from "@generatedart/cloudflare";
import {
  ACCOUNT_OPERATIONS,
  getAccount,
  getZone,
  listAccounts,
  listZones,
} from "@generatedart/cloudflare/inventory/accounts";
import { adapterContract, CANARY, check, run } from "../graph/contract.ts";
import {
  ACCOUNT,
  baseRows,
  context,
  enable,
  pages,
  row,
  SIBLING,
  single,
  type TestHost,
  testHost,
  ZONE,
} from "../graph/support.ts";

const zoneId = (n: number) => `2${String(n).padStart(31, "0")}`;
const zone = (n: number, over: object = {}) => ({
  id: zoneId(n),
  name: `zone-${n}.example.test`,
  account: { id: ACCOUNT, name: CANARY },
  owner: { id: CANARY },
  status: "active",
  type: "full",
  paused: false,
  plan: { legacy_id: "free", name: CANARY },
  created_on: "2026-01-01T01:00:00.5+01:00",
  name_servers: [CANARY],
  verification_key: CANARY,
  ...over,
});
/** 120 zones, of which the project was granted 1, 60 and 119. */
const make = (): TestHost => {
  const rows = [
    ...baseRows().filter((r) => r.ref.kind !== "zone"),
    row("zone", "site-zone", ZONE),
    row("zone", "art-zone", zoneId(60)),
    row("zone", "old-zone", zoneId(119)),
  ];
  const h = testHost(enable(ACCOUNT_OPERATIONS), rows);
  const all = Array.from({ length: 120 }, (_, i) => zone(i));
  h.client.answers.set("/zones", pages(all, 50));
  h.client.answers.set(`/zones/${ZONE}`, single(zone(1)));
  h.client.answers.set(
    `/accounts/${ACCOUNT}`,
    single({
      id: ACCOUNT,
      name: CANARY,
      type: "standard",
      settings: { abuse_contact_email: CANARY },
    }),
  );
  return h;
};
type Listed = Awaited<ReturnType<typeof listZones.run>>;
const aliases = (data: { ref: { alias: string } }[] | null) => data?.map((d) => d.ref.alias);

describe("accounts and zones", () => {
  adapterContract(make, [
    { tool: listZones, input: { accountAlias: "main" }, foreign: { accountAlias: "other" } },
    { tool: getZone, input: { zoneAlias: "site-zone" }, foreign: { zoneAlias: "other" } },
    { tool: getAccount, input: { accountAlias: "main" }, foreign: { accountAlias: "other" } },
  ]);

  it("finds granted zones among many and neither shows nor counts the others", async () => {
    const h = make();
    const o = await check(listZones, h, { accountAlias: "main" });
    assert.equal(o.status, "ok");
    assert.deepEqual(aliases(o.data), ["site-zone", "art-zone", "old-zone"]);
    assert.equal(o.provenance.coverage.items, 3);
    assert.equal(o.data[0]?.createdAt, "2026-01-01T00:00:00.500Z");
    assert.ok(!JSON.stringify(o).includes("zone-2."));
    assert.equal(h.client.sent[0]?.call.params, undefined);
  });

  it("stops reading when nothing granted is left to find", async () => {
    const h = make();
    h.directory.rows = h.directory.rows.filter((r) => r.ref.alias !== "old-zone");
    assert.equal((await check(listZones, h, { accountAlias: "main" })).status, "ok");
    assert.equal(h.client.sent.length, 2);
    const none = make();
    none.directory.rows = none.directory.rows.filter((r) => r.ref.kind !== "zone");
    const o = await run(listZones, none, { accountAlias: "main" });
    assert.deepEqual([o.status, o.data, o.provenance.requests], ["ok", [], 0]);
  });

  it("pages and filters by alias", async () => {
    const h = make();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const asked: object = {
        accountAlias: "main",
        limit: 1,
        ...(cursor === null ? {} : { cursor }),
      };
      const o: Listed = await run(listZones, h, asked);
      assert.equal(o.status, "ok");
      seen.push(...(aliases(o.data) ?? []));
      cursor = o.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(seen, ["site-zone", "art-zone", "old-zone"]);
    const o = await run(listZones, make(), { accountAlias: "main", filter: "art" });
    assert.deepEqual(aliases(o.data), ["art-zone"]);
  });

  it("refuses a cursor from another account, filter or caller, without a request", async () => {
    const h = make();
    h.directory.rows.push(
      row("account", "second", SIBLING),
      row("zone", "z", zoneId(7), { scope: "second" }),
    );
    const { nextCursor: cursor } = await run(listZones, h, { accountAlias: "main", limit: 1 });
    h.client.sent.length = 0;
    const tries = [
      await run(listZones, h, { accountAlias: "second", limit: 1, cursor }),
      await run(listZones, h, { accountAlias: "main", filter: "a", cursor }),
      await run(
        listZones,
        h,
        { accountAlias: "main", cursor },
        context({ principalId: "agent:b" }),
      ),
      await run(listAccounts, h, { cursor }),
    ];
    for (const o of tries) assert.equal(o.error?.code, "cursor_invalid");
    assert.equal(h.client.sent.length, 0);
  });

  it("keeps what it has when a later page fails, and continues from there", async () => {
    const h = make();
    const good = h.client.answers.get("/zones");
    assert.ok(Array.isArray(good));
    h.client.answers.set("/zones", good.with(1, { error: "rate_limited" }));
    const first = await check(listZones, h, { accountAlias: "main" });
    assert.equal(first.status, "partial");
    assert.deepEqual(aliases(first.data), ["site-zone"]);
    assert.deepEqual(first.provenance.coverage.missing, ["rest of the list: rate_limited"]);
    h.client.answers.set("/zones", good);
    const rest = await run(listZones, h, { accountAlias: "main", cursor: first.nextCursor });
    assert.deepEqual(aliases(rest.data), ["art-zone", "old-zone"]);
  });

  it("stops at its page budget, and at a provider that repeats a page", async () => {
    const h = make();
    h.client.answers.set(
      "/zones",
      pages(
        Array.from({ length: 700 }, (_, i) => zone(i + 200)),
        50,
      ),
    );
    const o = await check(listZones, h, { accountAlias: "main" });
    assert.equal(o.status, "partial");
    assert.equal(o.provenance.requests, 10);
    assert.ok(o.nextCursor !== null);
    const loop = make();
    const read = loop.client.read.bind(loop.client);
    loop.client.read = async <T>(...args: Parameters<typeof read>) => {
      const reply = await read<T>(...args);
      return { ...reply, nextCursor: "page-0" } as typeof reply;
    };
    assert.equal(
      (await run(listZones, loop, { accountAlias: "main" })).error?.code,
      "malformed_response",
    );
  });

  it("follows a renamed zone, and says when a granted one is gone, moved, or twice in the list", async () => {
    const h = make();
    h.client.answers.set("/zones", [
      {
        result: [
          zone(1, { name: "renamed.example.test" }),
          zone(1),
          zone(60, { account: { id: SIBLING } }),
        ],
      },
    ]);
    const o = await check(listZones, h, { accountAlias: "main" });
    assert.equal(o.status, "partial");
    assert.deepEqual(
      o.data.map((z) => z.name),
      ["renamed.example.test"],
    );
    assert.deepEqual(o.provenance.coverage.missing, [
      "zone/art-zone: malformed_response",
      "zone/old-zone: not in the provider's list",
    ]);
    h.client.answers.set(`/zones/${ZONE}`, single(zone(60)));
    assert.equal(
      (await run(getZone, h, { zoneAlias: "site-zone" })).error?.code,
      "malformed_response",
    );
  });

  it("does not call a zone absent when the list stops early", async () => {
    const h = make();
    h.client.answers.set("/zones", [{ result: [zone(1)], cut: true }]);
    const o = await check(listZones, h, { accountAlias: "main" });
    assert.deepEqual(o.provenance.coverage.missing, ["zones.list: incomplete"]);
    assert.deepEqual(aliases(o.data), ["site-zone"]);
  });

  it("does not take a zone for one of another granted account", async () => {
    const h = make();
    h.directory.rows = [row("account", "aside", SIBLING), ...h.directory.rows];
    assert.equal((await run(getZone, h, { zoneAlias: "site-zone" })).status, "ok");
    h.client.answers.set(`/zones/${ZONE}`, single(zone(1, { account: { id: SIBLING } })));
    const o = await run(getZone, h, { zoneAlias: "site-zone" });
    assert.equal(o.error?.code, "malformed_response");
  });

  it("passes on that the transport could not read everything", async () => {
    const h = make();
    const read = h.client.read.bind(h.client);
    h.client.read = async <T>(...args: Parameters<typeof read>) => {
      const reply = await read<T>(...args);
      if (reply.status !== "ok") return reply;
      const coverage = { complete: false, items: null, pages: null, missing: ["a part"] };
      return partial(reply.data, { ...reply.provenance, coverage }, "cut", reply.nextCursor);
    };
    const o = await run(getZone, h, { zoneAlias: "site-zone" });
    assert.equal(o.status, "partial");
    assert.deepEqual(o.provenance.coverage.missing, ["zones.get: incomplete"]);
  });

  it("asks about each granted account and about no other", async () => {
    const h = make();
    h.directory.rows.push(row("account", "second", SIBLING));
    const o = await check(listAccounts, h, {});
    assert.equal(o.status, "partial");
    assert.deepEqual(aliases(o.data), ["main"]);
    assert.deepEqual(o.provenance.coverage.missing, ["account/second: not_found"]);
    assert.deepEqual(
      h.client.sent.map((s) => s.path),
      [`/accounts/${ACCOUNT}`, `/accounts/${SIBLING}`],
    );
    const first = await run(listAccounts, h, { limit: 1 });
    const second = await run(listAccounts, h, { limit: 1, cursor: first.nextCursor });
    assert.equal(second.error?.code, "not_found");
    const none = testHost(enable(ACCOUNT_OPERATIONS), []);
    assert.equal((await run(listAccounts, none, {})).error?.code, "policy_denied");
  });

  it("does not choose between two zones with one alias", async () => {
    const h = make();
    h.directory.rows.push(
      row("account", "second", SIBLING),
      row("zone", "site-zone", zoneId(9), { scope: "second" }),
    );
    assert.equal((await run(getZone, h, { zoneAlias: "site-zone" })).error?.code, "policy_denied");
    assert.equal(h.client.sent.length, 0);
  });
});

it("an account cursor cannot be reused when the requested page size changes", async () => {
  const h = make();
  h.directory.rows.push(row("account", "second", SIBLING));
  const first = await run(listAccounts, h, { limit: 1 });
  assert.ok(first.nextCursor);
  h.client.sent.length = 0;
  const got = await run(listAccounts, h, { limit: 2, cursor: first.nextCursor });
  assert.equal(got.error?.code, "cursor_invalid");
  assert.equal(h.client.sent.length, 0);
});
