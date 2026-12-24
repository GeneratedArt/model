import fs from "node:fs";
import path from "node:path";
import { ARTIST } from "@generatedart/bench-contracts";
import {
  createIndex,
  FINALITY_POLICY,
  ingest,
  type IndexState,
  rebuildCache,
} from "@generatedart/bench-indexer";
import {
  DOCUMENTED_POLICY,
  type Evidence,
  parseEvidence,
  type ReleaseTrace,
  traceRelease,
} from "@generatedart/github-release";
import {
  approve,
  type Blocks,
  type ExpectedToken,
  importDirectory,
  importFile,
  PROFILES,
  reportRelease,
  restore,
} from "@generatedart/ipfs-provenance";
import {
  A,
  B,
  type BlockPlan,
  build,
  type Chain,
  FACTORY,
  ops,
  PROJECT,
  quiet,
  range,
  START,
} from "../../indexer/test/chain.ts";
import { writeZip } from "../../../packages/ipfs-provenance/test/zip-writer.ts";
import type { ContractRead, EditionEvidence, PhysicalRequest, Use } from "../src/index.ts";

export { A, B };
const PARAMETERS = PROFILES["legacy-v1"];
const REPOSITORY = "SyntheticOrg/art-waves";

/** Project in 100, token 0 minted to A in 101, moved to B in 102, then quiet blocks. */
export const plan = (...tail: BlockPlan[]): BlockPlan[] => [
  { ops: [], salt: "a" },
  { ops: [ops.mint(A)], salt: "a" },
  { ops: [ops.move(A, B, 0n)], salt: "a" },
  ...quiet(3),
  ...tail,
];
export const index = (chain: Chain): IndexState =>
  ingest(
    createIndex({ chainId: chain.headers[0]?.chainId ?? 0, factory: FACTORY, startBlock: START }),
    range(chain, START, START + chain.headers.length - 1),
  );
export const finalAt = (chain: Chain, number: number) => ({
  policy: FINALITY_POLICY,
  chainId: chain.headers[0]?.chainId ?? 0,
  tag: "finalized" as const,
  number,
  hash: chain.headers[number - START]?.hash ?? "",
});
export const blockAt = (chain: Chain, number: number): { number: number; hash: string } => ({
  number,
  hash: chain.headers[number - START]?.hash ?? "",
});

export const chain = build(plan());
export const HASH = chain.model.hashes.get(0n) ?? "";

const RENDERER = "https://render.invalid/render";
const zip = (files: Record<string, string>): Uint8Array =>
  writeZip(Object.entries(files).map(([name, text]) => ({ name, bytes: Buffer.from(text) })));
const bundleZip = zip({ "index.html": "<script src='art.js'></script>", "art.js": "draw()" });
const bundle = restore(approve(bundleZip, PARAMETERS), bundleZip, "clear");
const metadataZip = zip({
  "0.json": JSON.stringify({
    name: "Synthetic #0",
    animation_url: `${RENDERER}?cid=${bundle.root}&hash=${HASH}`,
  }),
});
const metadata = restore(approve(metadataZip, PARAMETERS), metadataZip, "clear");
export const BUNDLE = bundle.root;

const replacement = importDirectory(
  new Map([["index.html", Buffer.from("<p>another version</p>")]]),
  PARAMETERS,
);
const zipped = importFile(bundleZip, PARAMETERS);
/** A different working bundle, and the approved ZIP pinned as a file, as `pin.mjs` does. */
export const otherBundle = (): NonNullable<EditionEvidence["artifact"]> =>
  artifact({ bundleCid: replacement.root, blocks: [replacement.blocks, metadata.blocks] });
export const zipBundle = (): NonNullable<EditionEvidence["artifact"]> =>
  artifact({ bundleCid: zipped.root, metadataCid: zipped.root, blocks: [zipped.blocks] });

export function artifact(
  over: {
    bundleCid?: string;
    metadataCid?: string | null;
    blocks?: Blocks[];
    tokens?: ExpectedToken[];
  } = {},
): NonNullable<EditionEvidence["artifact"]> {
  const blocks = over.blocks ?? [bundle.blocks, metadata.blocks];
  const published = {
    bundleCid: over.bundleCid ?? bundle.root,
    metadataCid: over.metadataCid === undefined ? metadata.root : over.metadataCid,
  };
  return reportRelease({
    approved: {
      bundle: approve(bundleZip, PARAMETERS),
      metadata: approve(metadataZip, PARAMETERS),
    },
    published,
    renderer: RENDERER,
    tokens: over.tokens ?? [{ tokenId: "0", tokenHash: HASH }],
    providers: [
      {
        provider: "one",
        operator: "one",
        observedAt: "2026-02-01T00:00:00.000Z",
        acknowledged: true,
        getBlock: (cid) => blocks.find((b) => b.has(cid))?.get(cid),
      },
    ],
  });
}

/** The complete release fixture of #28, carrying this scenario's CIDs. */
export function release(edit: (e: Evidence) => Evidence | null = (e) => e): ReleaseTrace {
  const file = "../../../packages/github-release/fixtures/complete-release.json";
  let text = fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
  const original = parseEvidence(JSON.parse(text)).find((e) => e.observation.kind === "release");
  if (original?.observation.kind !== "release") throw new Error("fixture has no release");
  text = text
    .replaceAll(original.observation.bundleCid ?? "", bundle.root)
    .replaceAll(original.observation.metadataCid ?? "", metadata.root);
  return traceRelease(
    {
      repository: { id: 4242, fullName: REPOSITORY },
      tag: "v1.0.0",
      artist: "artist-a",
      curators: ["curator-1", "curator-2", "curator-3", "curator-4", "curator-5"],
      policy: DOCUMENTED_POLICY,
    },
    parseEvidence(JSON.parse(text)).flatMap((e) => edit(e) ?? []),
  );
}

export const contract: ContractRead = {
  chainId: 8453,
  address: PROJECT,
  blockHash: chain.headers.at(-1)?.hash ?? "",
  slug: "synthetic",
  artist: ARTIST,
  editionSize: "10",
  priceWei: "1000000000000000",
  royaltyBps: "750",
  bundleCid: bundle.root,
  metadataCid: metadata.root,
  rendererBase: RENDERER,
};

export const request: PhysicalRequest = {
  id: "req-1",
  contract: PROJECT,
  tokenId: "0",
  requester: B,
  signature: "valid",
  at: blockAt(chain, 104),
};

const grant = (use: Use) => ({
  id: `grant-${use}`,
  bundleCid: bundle.root,
  use,
  from: "2026-01-01T00:00:00.000Z",
  until: "2027-01-01T00:00:00.000Z",
  revoked: false,
});

/** Token 0, owned by B, with everything in order. */
export function complete(over: Partial<EditionEvidence> = {}): EditionEvidence {
  const state = index(chain);
  return {
    asOf: "2026-06-01T00:00:00.000Z",
    evidenceClass: "synthetic",
    terms: {
      repository: REPOSITORY,
      tag: "v1.0.0",
      slug: contract.slug,
      chainId: contract.chainId,
      artist: contract.artist,
      editionSize: contract.editionSize,
      priceWei: contract.priceWei,
      royaltyBps: contract.royaltyBps,
      bundleCid: bundle.root,
      rendererBase: RENDERER,
    },
    tokenId: "0",
    release: release(),
    artifact: artifact(),
    loadChecks: [],
    contract,
    index: { state, finality: [finalAt(chain, 105)], reads: [] },
    cache: rebuildCache(state).rows,
    render: {
      bundleCid: bundle.root,
      tokenHash: HASH,
      outputSha256: `sha256:${"0".repeat(64)}`,
      outcome: "pass",
    },
    grants: [grant("display"), grant("mint"), grant("render"), grant("print")],
    requests: [request],
    ...over,
  };
}
