import assert from "node:assert/strict";
import { test } from "node:test";
import { type ReleaseTrace, traceDigest } from "@generatedart/github-release";
import { build, ops } from "../../indexer/test/chain.ts";
import {
  ACTIONS,
  type Action,
  DIVERGENCES,
  type EditionEvidence,
  explain,
  type LoadCheck,
  parseUint,
  reconcile,
  royaltySignal,
  TermsError,
  type Use,
} from "../src/index.ts";
import {
  A,
  artifact,
  B,
  blockAt,
  BUNDLE,
  chain,
  complete,
  contract,
  finalAt,
  index,
  otherBundle,
  plan,
  release,
  request,
  zipBundle,
} from "./scenario.ts";

const terms = complete().terms;
const grants = (use: Use, over: object | null): Partial<EditionEvidence> => ({
  grants: complete().grants.flatMap((g) =>
    g.use !== use ? [g] : over === null ? [] : [{ ...g, ...over }],
  ),
});
const indexed = (of: typeof chain, finalized = 105): Partial<EditionEvidence> => ({
  index: { state: index(of), finality: [finalAt(of, finalized)], reads: [] },
  contract: { ...contract, blockHash: of.headers.at(-1)?.hash ?? "" },
  cache: null,
});
const later = build(plan({ ops: [ops.move(B, A, 0n)], salt: "a" }));
const returned = build(plan({ ops: [ops.move(B, A, 0n), ops.move(A, B, 0n)], salt: "a" }));
const reorganised = build([
  ...plan().slice(0, 2),
  ...plan()
    .slice(3)
    .map((b) => ({ ...b, salt: "b" })),
]);
const unhashed = (): NonNullable<EditionEvidence["index"]> => {
  const state = index(chain);
  const tokens = new Map([...state.tokens].map(([k, t]) => [k, { ...t, tokenHash: null }]));
  return { state: { ...state, tokens }, finality: [finalAt(chain, 105)], reads: [] };
};
const disputed = (): NonNullable<EditionEvidence["index"]> => {
  const { hash: blockHash } = blockAt(chain, 105);
  const read = { chainId: 8453, contract: contract.address, tokenId: "0", blockHash };
  const reads = [{ ...read, value: `0x${"cd".repeat(32)}` }];
  return { state: index(chain), finality: [finalAt(chain, 105)], reads };
};

/**
 * The expected answers, written by hand from the issue and the product's principles rather than
 * from the code. `dmrp` stands for display, mint, render and physical request. A capital letter
 * means that the action is blocked.
 */
const unread: NonNullable<EditionEvidence["artifact"]> = {
  ...artifact(),
  layout: {
    status: "unknown",
    findings: [{ code: "scan_incomplete", path: "art.js", cause: null }],
  },
};
const loadCheck = (over: Partial<LoadCheck> = {}): LoadCheck => ({
  bundleCid: BUNDLE,
  reviewer: "reviewer-1",
  checkedAt: "2026-05-01T00:00:00.000Z",
  outcome: "nothing_missing",
  evidenceClass: "synthetic",
  ...over,
});

const TABLE: [name: string, over: Partial<EditionEvidence>, expected: string, codes: string][] = [
  ["everything in order", {}, "dmrp", ""],
  ["same request notified twice", { requests: [request, { ...request }] }, "dmrp", ""],
  ["transfer after the request", indexed(later, 106), "dmrP", "owner_changed_since_request"],
  ["token left and came back", indexed(returned, 106), "dmrP", "owner_changed_since_request"],
  [
    "request by the previous owner",
    { requests: [{ ...request, requester: A }] },
    "dmrP",
    "requester_not_owner",
  ],
  [
    "request checked in an orphaned block",
    indexed(reorganised, 104),
    "dmrP",
    "request_block_orphaned",
  ],
  [
    "two different requests",
    { requests: [request, { ...request, id: "req-2" }] },
    "dmrP",
    "request_conflict",
  ],
  ["no request", { requests: [] }, "dmrP", "request_absent"],
  [
    "unsigned request",
    { requests: [{ ...request, signature: "not_checked" }] },
    "dmrP",
    "request_unsigned",
  ],
  [
    "unconfirmed index",
    { index: { state: index(chain), finality: [], reads: [] } },
    "dmrP",
    "index_unconfirmed",
  ],
  [
    "transfer newer than finality",
    { index: { state: index(chain), finality: [finalAt(chain, 101)], reads: [] } },
    "dmrP",
    "index_unconfirmed",
  ],
  [
    "finality evidence from another fork",
    { index: { state: index(chain), finality: [finalAt(reorganised, 103)], reads: [] } },
    "DMRP",
    "finality_conflict,metadata_unconfirmed",
  ],
  ["no index", { index: null }, "DMRP", "index_absent,metadata_unconfirmed"],
  [
    "index of Base Sepolia",
    { index: { ...indexed(build(plan(), 84532)).index!, reads: [] } },
    "DMRP",
    "chain_differs,metadata_unconfirmed",
  ],
  [
    "contract on Base Sepolia",
    { contract: { ...contract, chainId: 84532 } },
    "DMRP",
    "chain_differs",
  ],
  [
    "incorrect price",
    { contract: { ...contract, priceWei: "1000000000000001" } },
    "dMrp",
    "price_differs",
  ],
  ["edition sold out", { ...sized("1") }, "dMrp", "sold_out"],
  ["more tokens than the edition", { ...sized("0") }, "dMrp", "supply_exceeded"],
  [
    "contract holds another bundle",
    { contract: { ...contract, bundleCid: "bafyother" } },
    "dMRP",
    "contract_differs",
  ],
  [
    "contract not from the factory",
    { contract: { ...contract, address: A } },
    "DMRP",
    "contract_not_indexed,metadata_unconfirmed,request_absent,token_absent",
  ],
  [
    "contract names another artist",
    { contract: { ...contract, artist: B } },
    "DMRP",
    "contract_differs,contract_not_indexed",
  ],
  [
    "contract asks another royalty",
    { contract: { ...contract, royaltyBps: "751" } },
    "dMRP",
    "contract_differs",
  ],
  [
    "contract allows another size",
    { contract: { ...contract, editionSize: "11" } },
    "dMRP",
    "contract_differs",
  ],
  [
    "contract of another project",
    { contract: { ...contract, slug: "other" } },
    "DMRP",
    "contract_differs,contract_not_indexed",
  ],
  [
    "contract read in an unknown block",
    { contract: { ...contract, blockHash: "0x00" } },
    "DMRP",
    "contract_not_indexed",
  ],
  [
    "verified release of another repository",
    { release: resealed({ repository: "SyntheticOrg/art-other" }) },
    "dMrP",
    "release_differs",
  ],
  [
    "check against another approval",
    {
      artifact: {
        ...artifact(),
        integrity: { status: "mismatch", findings: ["bundle_cid_differs"] },
      },
    },
    "DMRp",
    "artifact_differs",
  ],
  [
    "check of another bundle",
    { artifact: { ...artifact(), subject: { ...artifact().subject, bundleCid: "bafyother" } } },
    "DMRp",
    "artifact_differs",
  ],
  [
    "render of another bundle",
    { render: { ...complete().render!, bundleCid: "bafyother" } },
    "dmRP",
    "render_differs",
  ],
  [
    "rights review denied the artwork",
    { artifact: { ...artifact(), rights: { status: "denied", evidence: "dec_x" } } },
    "DMRP",
    "rights_denied",
  ],
  [
    "a verified label without a release CID cannot identify the edition",
    { release: resealed({ bundleCid: null }) },
    "dMrP",
    "release_differs",
  ],
  [
    "release names other metadata",
    { release: resealed({ metadataCid: "bafyother" }) },
    "Dmrp",
    "metadata_broken",
  ],
  [
    "addresses in another case",
    {
      contract: {
        ...contract,
        address: contract.address.toUpperCase().replace("0X", "0x"),
        artist: contract.artist.toUpperCase(),
      },
      requests: [
        { ...request, requester: B.toUpperCase(), contract: contract.address.toUpperCase() },
      ],
    },
    "dmrp",
    "",
  ],
  [
    "another token's metadata is broken",
    {
      artifact: {
        ...artifact(),
        layout: {
          status: "broken",
          findings: [{ code: "metadata_malformed", path: "1.json", cause: null }],
        },
      },
    },
    "dmrp",
    "",
  ],
  [
    "contract not read, for a token never minted",
    { contract: null, tokenId: "999" },
    "DMRP",
    "contract_absent,metadata_not_checked,request_absent",
  ],
  [
    "contract names other metadata",
    { contract: { ...contract, metadataCid: "bafyother" } },
    "Dmrp",
    "metadata_not_on_contract",
  ],
  [
    "contract has no metadata yet",
    { contract: { ...contract, metadataCid: null } },
    "Dmrp",
    "metadata_not_on_contract",
  ],
  [
    "contract names another renderer",
    { contract: { ...contract, rendererBase: "https://other.example/" } },
    "DMRP",
    "contract_differs,metadata_not_on_contract",
  ],
  [
    "contract without metadata, checked in the bundle",
    {
      contract: { ...contract, metadataCid: null },
      artifact: { ...artifact(), subject: { ...artifact().subject, metadataCid: BUNDLE } },
    },
    "Dmrp",
    "metadata_broken",
  ],
  [
    "the same with an empty string",
    {
      contract: { ...contract, metadataCid: "" },
      artifact: { ...artifact(), subject: { ...artifact().subject, metadataCid: BUNDLE } },
    },
    "Dmrp",
    "metadata_broken",
  ],
  [
    "contract read before the last indexed block",
    { contract: { ...contract, blockHash: blockAt(chain, 104).hash } },
    "DMrp",
    "contract_stale",
  ],
  ["artwork that the scan cannot read", { artifact: unread }, "DMRp", "artwork_unread"],
  [
    "unreadable artwork that a person has checked",
    { artifact: unread, loadChecks: [loadCheck()] },
    "dmrp",
    "",
  ],
  [
    "unreadable artwork, checked for another bundle",
    { artifact: unread, loadChecks: [loadCheck({ bundleCid: "bafyother" })] },
    "DMRp",
    "artwork_unread",
  ],
  [
    "unreadable artwork, checked in the future",
    { artifact: unread, loadChecks: [loadCheck({ checkedAt: "2026-07-01T00:00:00.000Z" })] },
    "DMRp",
    "artwork_unread",
  ],
  [
    "a layout called unknown without a reason",
    { artifact: { ...artifact(), layout: { status: "unknown", findings: [] } } },
    "DMRp",
    "artwork_unread",
  ],
  [
    "a layout called broken without a reason",
    {
      artifact: { ...artifact(), layout: { status: "broken", findings: [] } },
      loadChecks: [loadCheck()],
    },
    "DMRp",
    "artwork_unread",
  ],
  [
    "layout with a status that is not known",
    {
      artifact: { ...artifact(), layout: { status: "fine" as "broken", findings: [] } },
      loadChecks: [loadCheck()],
    },
    "DMRp",
    "artwork_unread",
  ],
  [
    "a load check with an outcome that is not known",
    { artifact: unread, loadChecks: [loadCheck({ outcome: "fine" as "nothing_missing" })] },
    "DMRp",
    "artwork_broken,artwork_unread",
  ],
  [
    "a person found a file missing",
    { artifact: unread, loadChecks: [loadCheck({ outcome: "file_missing" }), loadCheck()] },
    "DMRp",
    "artwork_broken",
  ],
  [
    "contract not read",
    { contract: null },
    "DMRP",
    "contract_absent,metadata_unconfirmed,request_absent",
  ],
  [
    "verified release of another bundle",
    { release: resealed({ bundleCid: otherBundle().subject.bundleCid }) },
    "dMrP",
    "release_differs",
  ],
  [
    "release edited afterwards",
    { release: { ...release(), tag: "v1.0.1" }, terms: { ...terms, tag: "v1.0.1" } },
    "dMrP",
    "release_altered",
  ],
  ["changed release", { terms: { ...terms, tag: "v1.1.0" } }, "dMrP", "release_differs"],
  [
    "release without validation",
    { release: release((e) => (e.observation.kind === "check" ? null : e)) },
    "dMrP",
    "release_not_verified",
  ],
  ["no release evidence", { release: null }, "dMrP", "release_absent"],
  ["unavailable gateway", { artifact: artifact({ blocks: [] }) }, "DMRp", "artwork_unavailable"],
  [
    "another bundle published",
    { artifact: otherBundle() },
    "DMRp",
    "artifact_differs,metadata_broken",
  ],
  [
    "ZIP pinned as bundle and metadata",
    { artifact: zipBundle() },
    "DMRp",
    "artifact_differs,artwork_broken,metadata_broken,metadata_not_on_contract",
  ],
  [
    "event and contract read disagree",
    { index: disputed() },
    "DmRP",
    "metadata_unconfirmed,token_hash_conflict",
  ],
  ["artifact not checked", { artifact: null }, "DMRp", "artifact_absent"],
  [
    "metadata not published",
    { artifact: artifact({ metadataCid: null }) },
    "Dmrp",
    "metadata_broken,metadata_not_on_contract",
  ],
  [
    "artifact check without this token",
    { artifact: artifact({ tokens: [] }) },
    "Dmrp",
    "metadata_not_checked",
  ],
  [
    "artifact check of this token with another hash",
    {
      artifact: {
        ...artifact(),
        subject: { ...artifact().subject, tokens: [{ tokenId: "0", tokenHash: "0x00" }] },
      },
    },
    "Dmrp",
    "metadata_broken",
  ],
  [
    "token hash unresolved",
    { index: unhashed() },
    "DmRP",
    "cache_differs,metadata_unconfirmed,token_hash_unresolved",
  ],
  ["no render receipt", { render: null }, "dmrP", "render_absent"],
  [
    "render of another token",
    { render: { ...complete().render!, tokenHash: "0x00" } },
    "dmRP",
    "render_differs",
  ],
  [
    "failed render",
    { render: { ...complete().render!, outcome: "fail" } },
    "dmRP",
    "render_differs",
  ],
  ["unknown token", { tokenId: "7" }, "DmRP", "metadata_not_checked,request_absent,token_absent"],
  [
    "print rights expired",
    grants("print", { until: "2026-05-31T23:59:59.999Z" }),
    "dmrP",
    "grant_expired",
  ],
  [
    "print rights not started",
    grants("print", { from: "2026-07-01T00:00:00.000Z" }),
    "dmrP",
    "grant_expired",
  ],
  ["no print grant for the owner", grants("print", null), "dmrP", "grant_absent"],
  ["display rights revoked", grants("display", { revoked: true }), "Dmrp", "grant_revoked"],
  ["mint rights missing", grants("mint", null), "dMrp", "grant_absent"],
  ["render rights missing", grants("render", null), "dmRp", "grant_absent"],
  ["stale cache", { cache: staleCache() }, "dmrp", "cache_differs"],
];

function sized(editionSize: string): Partial<EditionEvidence> {
  return { contract: { ...contract, editionSize }, terms: { ...terms, editionSize } };
}
/** A consistent trace that differs in a field, as if it had been made for another release. */
function resealed(over: Partial<ReleaseTrace>): ReleaseTrace {
  const trace = { ...release(), ...over };
  return { ...trace, digest: traceDigest(trace) };
}
function staleCache(): NonNullable<EditionEvidence["cache"]> {
  const cache = structuredClone(complete().cache);
  assert.ok(cache?.editions[0]);
  cache.editions[0].owner_address = A;
  return cache;
}

for (const [name, over, expected, codes] of TABLE) {
  test(`state table: ${name}`, () => {
    const report = reconcile(complete(over));
    const letters: Record<Action, string> = {
      display: "d",
      mint: "m",
      render: "r",
      physical_request: "p",
    };
    const actual = ACTIONS.map((a) =>
      report.actions[a].status === "blocked" ? letters[a].toUpperCase() : letters[a],
    ).join("");
    assert.equal(actual, expected);
    assert.equal([...new Set(report.findings.map((f) => f.code))].sort().join(), codes);
    for (const finding of report.findings) {
      assert.ok(finding.evidence.length > 0);
      for (const key of finding.evidence) assert.ok(key in report.evidence, key);
      if (finding.state === "diverged") {
        assert.ok(
          finding.evidence.every((key) => report.evidence[key] !== null),
          finding.code,
        );
      }
      assert.ok(finding.explanation.length > 0 && finding.recovery.length > 0);
    }
  });
}

test("the ledger owner is reported even when the cache names someone else", () => {
  const report = reconcile(complete({ cache: staleCache() }));
  assert.equal(report.ledger.owner, B);
  const byCacheOwner = { cache: staleCache(), requests: [{ ...request, requester: A }] };
  assert.equal(reconcile(complete(byCacheOwner)).actions.physical_request.status, "blocked");
});

test("the next edition can be minted before any token exists to render or print", () => {
  const empty = build([{ ops: [], salt: "a" }]);
  const report = reconcile(
    complete({
      ...indexed(empty, 100),
      tokenId: null,
      requests: [],
      render: null,
      artifact: artifact({ metadataCid: null }),
    }),
  );
  assert.equal(report.actions.mint.status, "eligible");
  assert.equal(report.actions.render.status, "blocked");
  assert.equal(report.actions.physical_request.status, "blocked");
  assert.equal(report.ledger.supply, 0);
});

test("the next edition is not offered on a history that finality evidence contradicts", () => {
  const next = { tokenId: null, requests: [], render: null };
  assert.equal(reconcile(complete(next)).actions.mint.status, "eligible");
  const contradicted = { state: index(chain), finality: [finalAt(reorganised, 103)], reads: [] };
  assert.deepEqual(reconcile(complete({ ...next, index: contradicted })).actions.mint.blockers, [
    "finality_conflict",
  ]);
});

test("ownership never stands in for a print grant or a royalty payment", () => {
  const report = reconcile(complete(grants("print", null)));
  assert.equal(report.ledger.owner, request.requester);
  assert.deepEqual(report.actions.physical_request.blockers, ["grant_absent"]);
  assert.equal(report.royalty, "signal_only");
  assert.equal(royaltySignal("1000000000000000001", "750"), "75000000000000000");
  assert.throws(() => royaltySignal(((1n << 256n) - 1n).toString(), "750"), RangeError);
});

test("a grant for another bundle does not count", () => {
  const report = reconcile(complete(grants("display", { bundleCid: "bafyother" })));
  assert.deepEqual(report.actions.display.blockers, ["grant_absent"]);
});

test("wei stays exact and other number formats are refused", () => {
  assert.equal(parseUint("9007199254740993", "x"), 9007199254740993n);
  assert.throws(() => parseUint((1n << 256n).toString(), "x"), TermsError);
  for (const priceWei of ["1e15", "0.001", "-1", "01", "", " 1"]) {
    assert.throws(() => reconcile(complete({ contract: { ...contract, priceWei } })), TermsError);
  }
  assert.throws(() => reconcile(complete({ asOf: "today" })), TermsError);
});

test("a load check names a reviewer and settles nothing but the scan", () => {
  const { artist } = complete().terms;
  const nobody = [
    "",
    " ",
    "\0",
    "\u200b",
    "\u2060",
    "\u3164",
    "\u2800",
    ` ${artist.toUpperCase()}`,
    artist.slice(2),
    `eip155:8453:${artist}`,
    `${artist.slice(0, 9)}\u200b${artist.slice(9)}`,
    `${artist.slice(0, 9)}-${artist.slice(9)}`,
    `${artist.slice(0, 9)}\u0301${artist.slice(9)}`,
    artist.replace(/\d/g, (digit) => String.fromCodePoint(0xff10 + Number(digit))),
  ];
  for (const reviewer of nobody) {
    const input = complete({ loadChecks: [loadCheck({ reviewer })] });
    assert.throws(() => reconcile(input), TermsError, JSON.stringify(reviewer));
  }
  const settled = reconcile(complete({ artifact: unread, loadChecks: [loadCheck(), loadCheck()] }));
  assert.deepEqual(settled.artworkCheckedBy, ["reviewer-1"]);
  assert.match(explain(settled), /could not read all of the artwork.*"reviewer-1"/);
  const disputed = [loadCheck(), loadCheck({ reviewer: "reviewer-2", outcome: "file_missing" })];
  const overruled = reconcile(complete({ artifact: unread, loadChecks: disputed }));
  assert.deepEqual(overruled.artworkCheckedBy, []);
  const idle = reconcile(complete({ loadChecks: [loadCheck()] }));
  assert.deepEqual(idle.artworkCheckedBy, []);
  assert.doesNotMatch(explain(idle), /Load check/);
  const broken = artifact({ blocks: [] });
  const report = reconcile(complete({ artifact: broken, loadChecks: [loadCheck()] }));
  assert.equal(report.actions.display.status, "blocked");
});

test("a grant that does not say whether it was revoked is refused", () => {
  const [grant] = complete().grants;
  assert.ok(grant);
  const silent: Partial<typeof grant> = { ...grant };
  delete silent.revoked;
  assert.throws(() => reconcile(complete({ grants: [silent as typeof grant] })), TermsError);
});

test("the report carries the synthetic label of any of its evidence", () => {
  const real = { ...release(), evidenceClass: "observed" as const };
  const observed = {
    evidenceClass: "observed" as const,
    release: { ...real, digest: traceDigest(real) },
  };
  assert.equal(reconcile(complete(observed)).evidenceClass, "observed");
  assert.equal(reconcile(complete({ evidenceClass: "observed" })).evidenceClass, "synthetic");
  const checks = (evidenceClass: "observed" | "synthetic"): string =>
    reconcile(complete({ ...observed, loadChecks: [loadCheck({ evidenceClass })] })).evidenceClass;
  assert.equal(checks("observed"), "observed");
  assert.equal(checks("synthetic"), "synthetic");
  assert.equal(checks("other" as "observed"), "synthetic");
  assert.equal(
    reconcile(complete({ ...observed, evidenceClass: "synthetic" })).evidenceClass,
    "synthetic",
  );
  assert.ok(explain(reconcile(complete())).includes("(synthetic evidence)"));
});

test("the report is reproducible and changes with its evidence", () => {
  const report = reconcile(complete());
  assert.equal(reconcile(complete()).digest, report.digest);
  assert.notEqual(reconcile(complete({ render: null })).digest, report.digest);
  assert.ok(Object.values(report.evidence).every((d) => d?.startsWith("sha256:")));
});

test("the explanation gives each divergence, its recovery and its evidence", () => {
  const text = explain(reconcile(complete(indexed(later, 106))));
  const [explanation, recovery] = DIVERGENCES.owner_changed_since_request;
  assert.ok(text.includes("- physical_request: blocked (owner_changed_since_request)"));
  assert.ok(text.includes(explanation) && text.includes(recovery));
  assert.match(text, /Evidence: requests sha256:[0-9a-f]{64}; index sha256:/);
  assert.ok(explain(reconcile(complete({ release: null }))).includes("release not supplied"));
});

test("every divergence is reached by the state table", () => {
  const reached = new Set(TABLE.flatMap(([, , , codes]) => codes.split(",")));
  const missing = Object.keys(DIVERGENCES).filter((code) => !reached.has(code));
  assert.deepEqual(missing, []);
});
