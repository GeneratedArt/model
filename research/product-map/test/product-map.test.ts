import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parseJsonl } from "@generatedart/contracts";
import {
  buildProductMap,
  buildRecords,
  checkReceipt,
  compareNamespaces,
  diffFacts,
  extractFacts,
  findGaps,
  parseToml,
  quoteSource,
  registryState,
  type ProductMap,
  type Revision,
  STATEMENTS,
  workerFacts,
} from "../src/index.ts";

const FILES: Record<string, string> = {
  "workers/demo/wrangler.toml": `name = "demo"
[vars]
CHAIN_ID = "84532" # testnet
[[d1_databases]]
binding = "DB"
database_name = "demo"
database_id = "synthetic-id"
[[queues.producers]]
binding = "JOBS"
queue = "demo-jobs"
[triggers]
crons = ["* * * * *"]
[env.production]
vars = { ENVIRONMENT = "production" }
routes = [
  { pattern = "demo.invalid/*", zone_name = "demo.invalid" }
]
`,
  "workers/demo/src/index.ts": `const T = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"
);
env.DB.prepare("SELECT 1");
`,
  "contracts/src/Demo.sol": `contract Demo {
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Minted(address indexed minter);
}
`,
  "contracts/deployments/84532.json": `{"chainId":84532,"contracts":{"Factory":null}}`,
  "wrangler.jsonc": `{"assets":{"directory": "site/_site"}}`,
};

function tree(overrides: Record<string, string> = {}): Revision {
  const files = Object.entries({ ...FILES, ...overrides }).map(([path, body]) => {
    const bytes = new TextEncoder().encode(body);
    const blobSha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [path, { path, blobSha, bytes }] as const;
  });
  return {
    repository: "synthetic/demo",
    revision: "a".repeat(40),
    committedAt: "2026-01-01T00:00:00.000Z",
    files: new Map(files),
  };
}
const edit = (path: string, from: string, to: string): Revision => {
  const source = FILES[path]!;
  assert.ok(source.includes(from));
  return tree({ [path]: source.replace(from, to) });
};
const base = extractFacts(tree());
const subject = { repositoryId: 1, repository: "synthetic/demo", revision: "a".repeat(40) };

describe("revision drift", () => {
  const cases: [string, Revision, string[]][] = [
    [
      "binding name",
      edit("workers/demo/wrangler.toml", 'binding = "DB"', 'binding = "DATABASE"'),
      ["binding:demo:default:DATABASE", "binding:demo:default:DB"],
    ],
    [
      "cron",
      edit("workers/demo/wrangler.toml", '["* * * * *"]', '["*/5 * * * *"]'),
      ["cron:demo:default"],
    ],
    [
      "event signature",
      edit("contracts/src/Demo.sol", "uint256 indexed tokenId", "uint256 tokenId"),
      ["contract_event:Demo:Transfer"],
    ],
    [
      "output path",
      edit("wrangler.jsonc", "site/_site", "_site"),
      ["setting:root:default:assets.directory"],
    ],
  ];
  for (const [name, after, expected] of cases) {
    it(`flags a changed ${name}`, () => {
      assert.deepEqual(
        diffFacts(base, extractFacts(after)).map((c) => c.id),
        expected,
      );
    });
  }
  const changed = (path: string, before: string, after: string): string[] =>
    diffFacts(extractFacts(tree({ [path]: before })), extractFacts(tree({ [path]: after }))).map(
      (c) => c.id,
    );
  const step = (run: string): string => `jobs:\n  build:\n    steps:\n      - run: ${run}\n`;
  const upload = (path: string): string =>
    `steps:\n  - uses: actions/upload-pages-artifact@v3\n    with:\n      path: ${path}\n`;
  const PAGES = ".github/workflows/pages.yml";
  const outputs: [string, string, string, string, string][] = [
    ["-d", PAGES, step("jekyll build"), step("jekyll build -d site/_site"), "jekyll"],
    ["-dX", PAGES, step("jekyll build"), step("jekyll build -dout"), "jekyll"],
    [
      "--destination=",
      PAGES,
      step("jekyll build"),
      step("jekyll build --destination=site/_site"),
      "jekyll",
    ],
    [
      "a block script",
      PAGES,
      step("jekyll build"),
      step("|\n          jekyll build -d x"),
      "jekyll",
    ],
    [
      "a continued line",
      PAGES,
      step("|\n          jekyll build"),
      step("|\n          jekyll build \\\n            --destination x"),
      "jekyll",
    ],
    [
      "a continued line with CRLF",
      PAGES,
      step("|\r\n          jekyll build"),
      step("|\r\n          jekyll build \\\r\n            --destination x"),
      "jekyll",
    ],
    ["the uploaded path", PAGES, upload("_site"), upload("site/_site"), "upload"],
    [
      "working-directory",
      PAGES,
      `${step("jekyll build")}        working-directory: site\n`,
      `${step("jekyll build")}        working-directory: docs\n`,
      "working-directory",
    ],
    ["_config.yml", "_config.yml", "destination: a\n", "destination: b\n", "destination"],
    [
      "Astro outDir",
      "app/astro.config.mjs",
      'export default { outDir: "a" }',
      "export default { outDir: 'b' }",
      "outDir",
    ],
  ];
  for (const [name, path, before, after, key] of outputs) {
    it(`flags an output path changed through ${name}`, () => {
      assert.deepEqual(changed(path, before, after), [`output_path:${path}:${key}`]);
    });
  }
  it("reads no output path from a comment", () => {
    const quiet = `# jekyll build -d elsewhere\n${step("jekyll build")}`;
    assert.deepEqual(changed(PAGES, step("jekyll build"), quiet), []);
  });
  it("flags a changed registry address, schema statement and queue message", () => {
    const registry = "contracts/deployments/84532.json";
    const at = (digit: string): string =>
      `{"chainId":84532,"contracts":{"Factory":"0x${digit.repeat(40)}"}}`;
    assert.deepEqual(changed(registry, at("1"), at("2")), ["registry_address:84532:Factory"]);
    const sql = "workers/demo/migrations/0001.sql";
    for (const more of ["ALTER TABLE a ADD b TEXT;", "DROP TABLE a;"]) {
      assert.equal(changed(sql, "-- none\n", more).length, 1);
    }
    const table = (type: string): string => `CREATE TABLE a (\n  b ${type}\n);`;
    assert.equal(changed(sql, table("TEXT"), table("INTEGER")).length, 1);
    const send = (field: string): string => `env.Q.send({ type: "go", ${field} });`;
    assert.deepEqual(changed("workers/demo/src/q.ts", send("a: 1"), send("b: 1")), [
      "queue_message:demo:Q:go",
    ]);
  });
  it("ignores a moved line", () => {
    const after = edit("workers/demo/wrangler.toml", "[vars]", "# comment\n\n[vars]");
    assert.deepEqual(diffFacts(base, extractFacts(after)), []);
  });
});

describe("gaps", () => {
  it("reports missing consumers, non-inherited settings and unindexed events", () => {
    assert.deepEqual(
      findGaps(base).map((g) => `${g.code} ${g.subject}`),
      [
        "binding_unused demo:JOBS",
        "event_not_indexed Demo:Minted",
        "non_inherited_binding demo:production:DB",
        "non_inherited_binding demo:production:JOBS",
        "non_inherited_binding demo:production:produces:demo-jobs",
        "non_inherited_var demo:production:CHAIN_ID",
        "queue_without_consumer demo-jobs",
        "registry_unverified 84532",
      ],
    );
  });
  it("reports an event the indexer decodes with the wrong signature", () => {
    const after = edit("contracts/src/Demo.sol", "uint256 indexed tokenId", "uint256 tokenId");
    assert.ok(findGaps(extractFacts(after)).some((g) => g.code === "event_signature_mismatch"));
  });
});

describe("Worker configuration", () => {
  const ids = (body: string, path = "workers/w/wrangler.toml"): string[] =>
    workerFacts(path, body)
      .map((f) => `${f.id} = ${f.value}`)
      .sort();
  it("reads inline tables, table headers and JSON alike", () => {
    const inline = `name = "w"
d1_databases = [{ binding = "DB", database_name = "d", database_id = "x" }]
triggers = { crons = ["* * * * *"] }
route = "a.invalid/*"
`;
    const tables = `name = "w"
route = "a.invalid/*"
[[d1_databases]]
binding = "DB"
database_name = "d"
database_id = "x"
[triggers]
crons = ["* * * * *"]
`;
    const json = `{
  // comment with "quotes", and a trailing comma below
  "name": "w", "route": "a.invalid/*",
  "d1_databases": [{ "binding": "DB", "database_name": "d", "database_id": "x" }],
  "triggers": { "crons": ["* * * * *"] }, /* block */
}`;
    const expected = ids(tables);
    assert.equal(expected.length, 4);
    assert.deepEqual(ids(inline), expected);
    assert.deepEqual(ids(json, "workers/w/wrangler.jsonc"), expected);
  });
  it("keeps what it does not recognise, and hides resource IDs", () => {
    const facts = ids(`logpush = true
account_id = "private-id"
[[durable_objects.bindings]]
name = "ROOM"
class_name = "Room"
[[send_email]]
name = "MAIL"
[new_product]
key = "value"
`);
    assert.deepEqual(
      facts.map((f) => f.replace(/id=.*/, "id")),
      [
        "binding:w:default:MAIL = send_email",
        "binding:w:default:ROOM = durable_object:Room",
        "setting:w:default:account_id = id",
        "setting:w:default:logpush = true",
        "setting:w:default:new_product.key = value",
      ],
    );
    assert.ok(!facts.join().includes("private-id"));
  });
  it("refuses a file that is not a Worker configuration", () => {
    assert.throws(() => workerFacts("README.md", ""), /not a Worker configuration/);
    assert.throws(() => workerFacts("wrangler.json", "[]"), /not an object/);
  });
  it("names the Worker at the repository root", () => {
    assert.deepEqual(ids('name = "site"', "wrangler.toml"), ["worker:root:default = site"]);
  });
  it("reports missing bindings for an environment that sets none of them", () => {
    const top = FILES["workers/demo/wrangler.toml"]!.split("[env.production]")[0]!;
    for (const tail of ["[env.empty]\n", '[env.empty]\nname = "x"\n', "[env.empty.triggers]\n"]) {
      const facts = extractFacts(tree({ "workers/demo/wrangler.toml": top + tail }));
      const codes = findGaps(facts).map((g) => `${g.code} ${g.subject}`);
      assert.ok(codes.includes("non_inherited_binding demo:empty:DB"), tail);
      assert.ok(codes.includes("non_inherited_var demo:empty:CHAIN_ID"), tail);
    }
  });
});

describe("separate repositories", () => {
  it("reports shared external names and incompatible events without merging facts", () => {
    const other = extractFacts(
      tree({
        "contracts/src/Demo.sol": FILES["contracts/src/Demo.sol"]!.replace(
          "Minted(address indexed minter)",
          "Minted(uint256 indexed id)",
        ),
      }),
    );
    const result = compareNamespaces(base, other);
    assert.deepEqual(
      result.collisions.map((c) => c.value),
      ["d1_databases:demo", "demo.invalid/*", "demo"],
    );
    assert.deepEqual(result.sharedResources, [
      { left: "binding:demo:default:DB", right: "binding:demo:default:DB" },
    ]);
    assert.deepEqual(result.incompatibleEvents, [
      { name: "Minted", left: "Minted(address indexed)", right: "Minted(uint256 indexed)" },
    ]);
  });
});

describe("deployment registry", () => {
  const address = `0x${"1".repeat(40)}`;
  for (const [body, chain, expected] of [
    ['{"chainId":8453,"contracts":{}}', "8453", "unverified:empty"],
    ['{"chainId":8453,"contracts":{"F":null}}', "8453", "unverified:empty"],
    ['{"chainId":84532,"contracts":{"F":null}}', "8453", "unverified:chain_mismatch"],
    [
      `{"chainId":8453,"contracts":{"F":"0x${"0".repeat(40)}"}}`,
      "8453",
      "unverified:incomplete_or_placeholder",
    ],
    [
      `{"chainId":8453,"contracts":{"F":"${address}","G":null}}`,
      "8453",
      "unverified:incomplete_or_placeholder",
    ],
    [
      `{"chainId":8453,"contracts":{"F":"${address}"}}`,
      "8453",
      "unverified:address_recorded_without_chain_evidence",
    ],
  ] as const) {
    it(`never verifies: ${expected} for ${body.slice(0, 48)}`, () => {
      assert.equal(registryState(body, chain), expected);
    });
  }
});

describe("toml", () => {
  it("rejects syntax it does not understand instead of skipping it", () => {
    for (const bad of ["a = 1.5", "a = 2026-01-01", "a = 'x'", 'a = "x" b = 1', "a.b = 1"]) {
      assert.throws(() => parseToml(bad), /toml line 1/);
    }
    assert.throws(() => parseToml("\na = [1 2]"), /toml line 2: expected , or \]/);
    assert.throws(() => parseToml("a = 1.5"), /unsupported syntax/);
    for (const twice of ["a = 1\na = 2", "[t]\n[t]", "a = { b = 1, b = 2 }"]) {
      assert.throws(() => parseToml(twice), /duplicate/);
    }
    assert.equal(parseToml("[[t]]\na = 1\n[[t]]\na = 1").length, 4);
  });
});

describe("claims", () => {
  const build = (quote: string, extra: object = {}) =>
    buildRecords(
      tree(),
      subject,
      "synthetic",
      "2026-01-01T00:00:00.000Z",
      [
        {
          id: "demo",
          service: "site",
          basis: "configured",
          statement: "Synthetic.",
          quotes: [{ path: "wrangler.jsonc", text: quote }],
          ...extra,
        },
      ],
      [],
    );
  it("fails when a quote is absent, and when an exercised claim has no receipt", () => {
    assert.equal(build("site/_site").length, 2);
    assert.throws(() => build("not in the file"), /quote not found/);
    const absent = { quotes: [{ path: "absent.md", text: "x" }] };
    assert.throws(() => build("site/_site", absent), /no such file/);
    assert.throws(() => build("site/_site", { basis: "exercised" }), /needs a receipt/);
    assert.throws(() => build("site/_site", { receipts: ["absent"] }), /missing receipt/);
  });
  it("refuses a receipt that is empty, unisolated or from other source", () => {
    const path = "wrangler.jsonc";
    const good = {
      exercise: "r",
      product: { repository: "synthetic/demo", revision: "a".repeat(40) },
      environment: { networkNamespaceIsolated: true },
      sources: [{ path, sha256: createHash("sha256").update(FILES[path]!).digest("hex") }],
      observations: [{ check: "x" }],
    };
    const check = (over: object): void => {
      const bytes = Buffer.from(JSON.stringify({ ...good, ...over }));
      checkReceipt(tree(), { name: "r", bytes });
    };
    check({});
    const cases: [object, RegExp][] = [
      [{ exercise: "other" }, /another exercise/],
      [{ product: { ...good.product, repository: "synthetic/x" } }, /another repository/],
      [{ product: { ...good.product, revision: "b".repeat(40) } }, /another revision/],
      [{ environment: { networkNamespaceIsolated: false } }, /not isolated/],
      [{ sources: [] }, /empty/],
      [{ observations: [] }, /empty/],
      [{ sources: [{ path, sha256: "0".repeat(64) }] }, /ran a different/],
      [{ sources: [{ path: "absent", sha256: "0".repeat(64) }] }, /ran a different/],
    ];
    for (const [over, message] of cases)
      assert.throws(() => {
        check(over);
      }, message);
    assert.throws(() => {
      checkReceipt(tree(), { name: "r", bytes: Buffer.from("{}") });
    }, /receipt r/);
  });
  it("rejects an ambiguous quote", () => {
    assert.throws(
      () =>
        quoteSource(
          tree(),
          subject,
          "synthetic",
          "2026-01-01T00:00:00.000Z",
          "workers/demo/wrangler.toml",
          "demo",
        ),
      /ambiguous/,
    );
  });
  it("never lets a claim change production state", () => {
    const map = buildProductMap(tree(), subject, STATEMENTS);
    assert.deepEqual([...new Set(map.services.map((s) => s.production))], ["unknown"]);
  });
});

describe("committed website map", () => {
  const read = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
  const map = JSON.parse(read("website-363e142.map.json").toString()) as ProductMap;
  const records = parseJsonl(read("website-363e142.records.jsonl"));

  it("covers every statement and gives every asserted service a locator", () => {
    const claims = records.filter((r) => r.schema === "Claim");
    assert.equal(claims.length, STATEMENTS.length);
    for (const c of claims) if (c.kind !== "gap") assert.ok(c.evidence.length > 0, c.id);
    for (const s of map.services) assert.ok(Object.values(s.claims).flat().length > 0, s.id);
  });
  it("claims no observed production behaviour", () => {
    assert.ok(records.every((r) => r.schema !== "Claim" || r.basis !== "observed"));
    assert.deepEqual([...new Set(map.services.map((s): string => s.production))], ["unknown"]);
  });
  it("labels every receipt that had made-up inputs as synthetic", () => {
    const observed = records.filter(
      (r) =>
        r.schema === "SourceRef" &&
        r.origin.kind === "document" &&
        r.provenance.evidenceClass === "observed",
    );
    assert.deepEqual(
      observed.map((r) => r.id),
      ["src_exercise-contracts-build", "src_exercise-release-template"],
    );
  });
  it("records that no worker in the revision has a test", () => {
    const untested = map.services.filter((s) => s.tests.length === 0).map((s) => s.id);
    assert.deepEqual(
      ["api", "github-bot", "indexer", "renderer", "capture"].filter((s) => !untested.includes(s)),
      [],
    );
  });
});
