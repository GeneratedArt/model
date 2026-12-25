import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, type Sha256 } from "@generatedart/contracts";
import type { ConfigSource } from "../../../src/change/iac/index.ts";
import type { Outcome } from "../../../src/core/contracts/index.ts";
import { CATALOGUE, schemaProblems } from "../../../src/mcp/registry/index.ts";
import {
  CONFIGURATION_TOOL_IDS,
  CONNECTED,
  type ConfigurationHost,
  withConfigurations,
} from "../../../src/mcp/server/index.ts";
import { Room, safe } from "../../../src/mcp/server/plan-view.ts";
import { grant, id, ref } from "../../identity/grants/world.ts";
import { queue, setUp } from "./hosted.ts";

// A registered Wrangler file through the whole connector, with the real reviewer, policy and
// grants. The files are invented.

const TOOL = "validate_configuration";
const FILE = `
name = "alpha-api-development"
main = "src/index.ts"
compatibility_date = "2026-01-01"
routes = [{ pattern = "api.alpha.example/*", zone_name = "alpha.example" }]
[[kv_namespaces]]
binding = "CACHE"
id = "${id("kv cache")}"
`;
const QUEUE = `
[[queues.producers]]
binding = "JOBS"
queue = "jobs-queue"
`;
interface Checked {
  result: string;
  sourceDigest: string;
  reviewDigest: string | null;
  bindings: { name: string; type: string; alias: string | null }[];
  diagnostics: { level: string; at: string; what: string }[];
}
const input = { configRef: "cfg_api00001", workerAlias: "api-dev", scopeAlias: "shared" };

async function world(over: Parameters<typeof grant>[0] = {}) {
  const files = new Map<string, string>();
  const configs = new Map<string, ConfigSource>();
  const store: ConfigurationHost["store"] = {
    config: (name) => Promise.resolve(configs.get(name) ?? null),
    bytes: (digest) => {
      const text = files.get(digest);
      if (text === undefined) throw new Error("none");
      return Buffer.from(text);
    },
  };
  const register = (text: string, fields: Partial<ConfigSource> = {}, name = input.configRef) => {
    const digest: Sha256 = sha256(text);
    files.set(digest, text);
    configs.set(name, {
      ...{ worker: ref(), path: "wrangler.toml", digest, commit: "1".repeat(40) },
      ...{ lockDigest: sha256("lock"), wrangler: "4.50.0", section: null, ...fields },
    });
  };
  const cache = {
    ...ref({ kind: "kv_namespace", alias: "cache" }),
    ...{ name: null, path: [{ name: "namespace_id", id: id("kv cache") }] },
  };
  const host = await setUp(
    {
      ...{ allowedToolIds: [TOOL], allowedOperationIds: ["iac.configuration.validate"] },
      ...{ resourceAliases: ["api-dev", "jobs-dev", "cache"], ...over },
    },
    [cache, queue("jobs", "jobs-queue")],
    {
      configurations: {
        store,
        zones: [
          {
            ref: ref({ kind: "zone", alias: "main-zone", scopeAlias: "main-zone" }),
            name: "alpha.example",
          },
        ],
        pinned: {
          ...{ wrangler: "4.50.0", terraform: "1.14.0", pulumi: "3.200.0" },
          providers: { terraform: "5.12.0", pulumi: "6.10.0" },
        },
      },
    },
  );
  register(FILE);
  const check = async (text: string, fields?: Partial<ConfigSource>) => {
    register(text, fields);
    return host.invoke(TOOL, input);
  };
  return { ...host, files, register, check };
}
function dataOf(outcome: Outcome<unknown>): Checked {
  assert.notEqual(outcome.data, null, JSON.stringify(outcome));
  return outcome.data as Checked;
}
const gapsOf = (outcome: Outcome<unknown>) => outcome.provenance.coverage.missing;

test("a valid file is valid, with the aliases of what it binds and no request", async () => {
  const w = await world();
  const got = await w.invoke(TOOL, input);
  assert.equal(got.status, "ok", JSON.stringify(got));
  const data = dataOf(got);
  assert.equal(data.result, "valid");
  assert.deepEqual(data.bindings, [{ name: "CACHE", type: "kv_namespace", alias: "cache" }]);
  assert.deepEqual(data.diagnostics, [
    { level: "warning", at: "/routes", what: "an upload does not apply this" },
  ]);
  assert.equal(data.sourceDigest, sha256(FILE));
  assert.match(data.reviewDigest ?? "", /^sha256:/);
  assert.equal(got.provenance.evidenceClass, "synthetic");
  assert.equal(w.http.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(got), new RegExp(id("kv cache")));
});

test("what nobody could resolve is never valid", async () => {
  const w = await world();
  const durable = `
[[durable_objects.bindings]]
name = "ROOM"
class_name = "Room"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]
`;
  for (const [more, type] of [
    [QUEUE, "queue"],
    [durable, "durable_object_namespace"],
  ] as const) {
    const got = await w.check(FILE + more);
    assert.equal(got.status, "partial", JSON.stringify(got));
    assert.deepEqual(gapsOf(got), ["bindings: not_resolved"]);
    assert.equal(dataOf(got).result, "unknown");
    assert.equal(dataOf(got).bindings.find((one) => one.type === type)?.alias, null);
  }
  // A known mistake weighs more than something unknown.
  const both = await w.check((FILE + QUEUE).replace(id("kv cache"), id("kv other")));
  assert.equal(dataOf(both).result, "invalid");
  assert.equal(both.status, "partial");
});

test("a mistake makes the file invalid and comes before the warnings", async () => {
  const w = await world();
  const errors = async (text: string, fields?: Partial<ConfigSource>) => {
    const got = await w.check(text, fields);
    const { result, diagnostics } = dataOf(got);
    assert.equal(result, "invalid");
    const levels = diagnostics.map(({ level }) => level);
    assert.deepEqual(levels, levels.toSorted());
    assert.equal(levels[0], "error");
    return { got, all: diagnostics.map(({ at, what }) => `${at} ${what}`).join("\n") };
  };
  const foreign = await errors(FILE.replace(id("kv cache"), id("kv other")));
  assert.match(foreign.all, /\/CACHE what it binds is not granted/);
  assert.equal(dataOf(foreign.got).bindings[0]?.alias, "(not granted)");
  assert.doesNotMatch(JSON.stringify(foreign.got), new RegExp(id("kv other")));
  assert.match((await errors(FILE.replace("alpha-api", "beta-api"))).all, /names another Worker/);
  assert.match(
    (await errors(FILE.replaceAll("alpha.example", "beta.example"))).all,
    /granted zone/,
  );
  assert.match((await errors(FILE, { wrangler: "4.49.0" })).all, /another version of Wrangler/);
  const secret = `${FILE}[vars]\nAPI_TOKEN = "canary-value-1234"\n${QUEUE}`;
  const found = await errors(secret);
  assert.match(found.all, /API_TOKEN/);
  assert.doesNotMatch(JSON.stringify(found.got), /canary/);
});

test("a file that cannot be read is invalid, and its text stays out", async () => {
  const w = await world();
  const got = await w.check(`${FILE}\nname = "canary"\n`.replace("[[kv", "[[kv"));
  const twice = await w.check(`name = "canary"\nname = "canary"\n`);
  assert.equal(dataOf(got).result, "invalid");
  assert.equal(twice.status, "partial");
  assert.deepEqual(gapsOf(twice), ["file: not_readable"]);
  const { result, reviewDigest, diagnostics, bindings } = dataOf(twice);
  assert.deepEqual([result, reviewDigest, bindings], ["invalid", null, []]);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!.what, /line 2/);
  assert.doesNotMatch(JSON.stringify([got, twice]), /canary/);
});

test("a secret in the place of a name does not come back", async () => {
  const w = await world();
  const code = "Ab3dEf6hIj9kLm2nOp5qRs8t";
  // Put together here, so that no scanner takes this file for a leak.
  const marked = ["sk", "rk", "whsec"].map((start) => `${start}_live_${code}`);
  for (const secret of [...marked, `X${code}`, `CACHE_${code}`]) {
    const named = await w.check(FILE.replace('"CACHE"', `"${secret}"`));
    const listed = await w.check(`${FILE}[secrets]\nrequired = ["${secret}"]\n`);
    const variable = await w.check(`${FILE}[vars]\n${secret} = "x"\n`);
    for (const got of [named, listed, variable]) {
      assert.doesNotMatch(JSON.stringify(got), new RegExp(code));
      // Refused by the reviewer, or left out here and named.
      assert.ok(got.status === "partial" || dataOf(got).result === "invalid");
    }
    assert.ok(dataOf(named).bindings.every(({ name }) => name.includes("(withheld)")));
  }
  // Also where the file says something wrong about it. The reviewer does not know this kind.
  const word = "abcdEfghIjkl";
  const name = `glpat_${word}`;
  const text = FILE.replace('"CACHE"', `"${name}"`);
  const foreign = await w.check(text.replace(id("kv cache"), id("kv other")));
  assert.ok(dataOf(foreign).diagnostics.some(({ at }) => /^\/\((withheld|unnamed)\)$/.test(at)));
  const twice = await w.check(`${text}[vars]\n${name} = "x"\n`);
  assert.ok(
    dataOf(twice).diagnostics.some(({ what }) => /\((withheld|unnamed)\) is defined/.test(what)),
  );
  assert.doesNotMatch(JSON.stringify([foreign, twice]), new RegExp(word));
  // Ordinary names stay.
  const usual = "DURABLE_STORAGE_FOR_ROOMS_V2";
  const kept = await w.check(FILE.replace('"CACHE"', `"${usual}"`));
  assert.deepEqual([kept.status, dataOf(kept).bindings[0]?.name], ["ok", usual]);
});

test("words that begin like a key are withheld without any digit", () => {
  const word = "abcdEfghIjkl";
  const starts = [
    ...["sk_live_", "rk_live_", "pk_live_", "whsec_", "ghp_", "github_pat_", "eyJ"],
    ...["glpat-", "xoxb-", "session_sk_"],
  ];
  for (const start of starts) {
    const room = new Room("synthetic");
    assert.equal(
      safe(room, `the name ${start}${word} is odd`, "part"),
      "the name (withheld) is odd",
    );
    assert.deepEqual([...room.missing], ["part"]);
  }
  const room = new Room("synthetic");
  assert.equal(safe(room, `https://:${word}@host.example/x`, "part"), "(withheld)");
  assert.equal(safe(room, "-----BEGIN something", "part"), "(withheld)");
  // Put together here, so that no scanner takes this file for a leak.
  assert.equal(safe(room, `the AKIA${"QRSTUVWXYZ".repeat(2)}`, "part"), "the (withheld)");
  // What `Room` does with every text happens too.
  assert.equal(safe(room, "a\u202eb", "part"), "a\\u{202e}b");
  assert.equal(
    safe(new Room("synthetic"), "/env/preview/kv_namespaces", "p"),
    "/env/preview/kv_namespaces",
  );
});

test("ordinary names are not taken for keys", () => {
  const names = [
    ...[
      "RK_SESSION_STORE",
      "SK_INDEX_NAME",
      "PK_COLUMN_NAME",
      "pk_column_name",
      "GHA_WORKFLOW_RUNS",
    ],
    ...["asiaPacificRegion", "notificationDeliveryV2", "task_queue_binding", "disk_usage_history"],
  ];
  for (const name of names) {
    const room = new Room("synthetic");
    assert.equal(safe(room, name, "part"), name);
    assert.equal(room.missing.size, 0);
  }
});

test("a grant that changes during the check ends it", async () => {
  const w = await world();
  const { policy } = w.identity;
  const real = policy.authorize.bind(policy);
  let asked = 0;
  policy.authorize = async (request) => {
    const decision = await real(request);
    // Right after the reviewer has asked for the last time.
    if (request.descriptor.id === "iac.configuration.validate" && ++asked === 3)
      w.world.load(
        grant({
          ...{ allowedToolIds: [TOOL], allowedOperationIds: ["iac.configuration.validate"] },
          ...{ resourceAliases: ["api-dev", "jobs-dev"], revision: 2 },
        }),
      );
    return decision;
  };
  const got = await w.invoke(TOOL, input);
  assert.equal(asked, 3);
  assert.deepEqual([got.data, got.error?.code], [null, "policy_denied"]);
  assert.doesNotMatch(JSON.stringify(got), /"cache"/);
});

test("what a file leaves out by a wrong name is a mistake", async () => {
  const w = await world();
  for (const text of [
    '[[queues.producer]]\nbinding = "J"\nqueue = "q"',
    '[[durable_objects.binding]]\nname = "R"\nclass_name = "R"',
  ])
    assert.equal(dataOf(await w.check(`${FILE}${text}\n`)).result, "invalid");
});

test("many variables in many environments end with an answer", async () => {
  const w = await world();
  const vars = Array.from({ length: 1500 }, (_, i) => `V${i} = "x"`).join("\n");
  const environments = Array.from({ length: 1500 }, (_, i) => `[env.e${i}]`).join("\n");
  const got = await w.check(`${FILE}[vars]\n${vars}\n${environments}\n`);
  assert.equal(dataOf(got).result, "invalid");
  const errors = dataOf(got).diagnostics.filter(({ level }) => level === "error");
  // The review may name other limits as well.
  for (const [at, what] of [
    ["/vars", "more than 1000 entries"],
    ["/env", "more than 50 environments"],
  ])
    assert.ok(
      errors.some((one) => one.at === at && one.what === what),
      what,
    );
});

test("a long list names its end", async () => {
  const w = await world();
  const vars = Array.from({ length: 230 }, (_, i) => `V${i} = "x"`).join("\n");
  const got = await w.check(`${FILE}[vars]\n${vars}\n`);
  assert.deepEqual(gapsOf(got), ["bindings"]);
  assert.equal(dataOf(got).bindings.length, 200);
  const unknown = Array.from(
    { length: 230 },
    (_, i) => `[[kv_namespaces]]\nbinding = "K${i}"\nid = "${id(`kv ${i}`)}"`,
  ).join("\n");
  const wrong = await w.check(`${FILE}${unknown}\n`);
  assert.deepEqual(gapsOf(wrong), ["bindings", "diagnostics"]);
  assert.equal(dataOf(wrong).diagnostics.length, 200);
});

test("a file that is not this Worker's looks like one that does not exist", async () => {
  const w = await world();
  const refused = async (over: object = {}, context = {}) => {
    const got = await w.invoke(TOOL, { ...input, ...over }, context);
    assert.equal(got.data, null, JSON.stringify(got));
    assert.deepEqual([got.provenance.coverage.complete, gapsOf(got)], [false, ["result"]]);
    return got.error;
  };
  const none = await refused({ configRef: "cfg_none0001" });
  assert.equal(none?.code, "policy_denied");
  // The caller holds this Worker too, but the file is not its own.
  assert.deepEqual(await refused({ workerAlias: "jobs-dev" }), none);
  // The right name in another scope.
  assert.equal((await refused({ scopeAlias: "main-zone" }))?.code, "policy_denied");
  for (const worker of [ref({ environment: "production" }), ref({ kind: "queue" })]) {
    w.register(FILE, { worker });
    assert.deepEqual(await refused(), none);
  }
  w.register(FILE);
  assert.equal((await refused({ workerAlias: "beta-only" }))?.code, "policy_denied");
  assert.equal(
    (await refused({}, { projectKey: "beta", principalId: "model-b" }))?.code,
    none.code,
  );
  assert.equal((await refused({ configRef: "../wrangler.toml" }))?.code, "invalid_request");
  assert.equal((await refused({ configRef: "release_api00001" }))?.code, "invalid_request");

  // The registered digest is the only one that counts.
  w.files.set(sha256(FILE), `${FILE}# changed`);
  assert.equal((await refused())?.code, "plan_mismatch");
  w.files.clear();
  assert.equal((await refused())?.code, "plan_mismatch");
  w.register(FILE, { commit: "short" });
  assert.equal((await refused())?.code, "invalid_request");

  const without = await world({ allowedOperationIds: ["zones.get"] });
  const denied = await without.invoke(TOOL, input);
  assert.deepEqual([denied.data, denied.error?.code], [null, "policy_denied"]);
});

test("the tool is closed, reads only, and is there only with a store", async () => {
  const [tool] = withConfigurations(CATALOGUE).filter((one) =>
    CONFIGURATION_TOOL_IDS.includes(one.id),
  );
  assert.deepEqual(schemaProblems(tool!.inputSchema, "input"), []);
  assert.deepEqual(schemaProblems(tool!.outputSchema, "output"), []);
  assert.equal(tool!.risk, "READ");
  assert.ok(tool!.version > CATALOGUE.find((one) => one.id === TOOL)!.version);
  assert.throws(() => withConfigurations([]), /not in the catalogue/);
  // A configuration alone cannot be planned as a release.
  assert.equal(CONNECTED.has("deploy_configuration"), false);
  const { connector, world: identity } = await setUp({ allowedToolIds: [TOOL] });
  assert.deepEqual(connector.tools(identity.context()), []);
});
