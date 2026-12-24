import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parseJsonl } from "@generatedart/contracts";
import {
  buildProductMap,
  buildRecords,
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
      ["output_path:wrangler.jsonc:assets.directory"],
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
    assert.throws(() => build("site/_site", { basis: "exercised" }), /needs a receipt/);
    assert.throws(() => build("site/_site", { receipts: ["absent"] }), /missing receipt/);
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
  it("records that no worker in the revision has a test", () => {
    const untested = map.services.filter((s) => s.tests.length === 0).map((s) => s.id);
    assert.deepEqual(
      ["api", "github-bot", "indexer", "renderer", "capture"].filter((s) => !untested.includes(s)),
      [],
    );
  });
});
