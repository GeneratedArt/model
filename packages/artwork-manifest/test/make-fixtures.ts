// Rebuilds the valid fixtures: node packages/artwork-manifest/test/make-fixtures.ts
import { writeFileSync } from "node:fs";
import { sha256 } from "@generatedart/contracts";
import {
  bundleDigest,
  GA_FIRST8,
  gaFirst8,
  intentDigest,
  manifestDigest,
  recipeDigest,
  sampleDigest,
  serializeManifest,
  tokenIdentity,
} from "../src/index.ts";
import type { ArtworkManifest, Environment, Reproducibility } from "../src/index.ts";

const fake = (label: string) => sha256(`synthetic fixture ${label}`);
const HASH = `0x${"deadbeef".repeat(8)}`;
const T0 = "2026-01-01T00:00:00.000Z";
const canvas: Environment = {
  engine: "chromium",
  engineVersion: "synthetic-1",
  graphicsApi: "canvas2d",
  adapterClass: "not-applicable",
  adapter: null,
};

/** Recompute the digests that follow from the rest of a manifest. */
export function reseal(m: ArtworkManifest): ArtworkManifest {
  m.bundle.digest = bundleDigest(m.bundle.files);
  if (m.intentApproval.status === "approved") {
    m.intentApproval.intentDigest = intentDigest(m);
    if (m.seed.source !== "token-hash")
      m.intentApproval.sampleDigest = m.seed.source === "sample" ? sampleDigest(m) : null;
  }
  const recipe = recipeDigest(m);
  for (const v of m.verification) v.recipeDigest = recipe;
  return m;
}

function base(name: string, reproducibility: Reproducibility): ArtworkManifest {
  const file = (path: string, role: "document" | "code" | "library", mediaType: string) => ({
    path,
    digest: fake(path),
    byteLength: path.length * 10,
    mediaType,
    role,
  });
  return {
    schema: "ArtworkManifest",
    schemaVersion: 1,
    id: `art_synthetic-${name}`,
    status: "draft",
    artwork: {
      artistId: "artist-synthetic",
      projectId: `project-${name}`,
      title: `Synthetic ${name} study`,
    },
    source: {
      repository: "synthetic/example",
      repositoryId: 1,
      commit: "a".repeat(40),
      tree: "b".repeat(40),
      tag: "v1.0.0",
    },
    bundle: {
      digest: fake("placeholder"),
      entrypoint: "index.html",
      archiveDigest: fake("archive"),
      files: [
        file("index.html", "document", "text/html"),
        file("src/sketch.js", "code", "text/javascript"),
        file("vendor/p5.min.js", "library", "text/javascript"),
      ],
    },
    dependencies: [
      { name: "p5", version: "1.11.13", files: ["vendor/p5.min.js"], license: "LGPL-2.1" },
    ],
    externalInputs: [],
    seed: {
      source: "sample",
      input: HASH,
      mapping: GA_FIRST8,
      seed32: gaFirst8(HASH),
      streams: [
        { name: "ga.rand", algorithm: "mulberry32", seeding: "token-seed" },
        { name: "p5.random", algorithm: "p5-lcg", seeding: "derived" },
        { name: "p5.noise", algorithm: "p5-perlin", seeding: "derived" },
      ],
    },
    parameters: [
      { name: "density", type: "integer", value: 120, unit: "count" },
      { name: "spread", type: "number", value: 0.35, unit: null },
      {
        name: "ground",
        type: "color",
        value: { space: "srgb", components: [0.1, 0.1, 0.12], alpha: 1 },
      },
    ],
    runtime: {
      renderer: {
        name: "generatedart-renderer",
        revision: "363e142fb9f636478761e80d94e6dfe752e98159",
        digest: null,
      },
      requires: { graphicsApi: "canvas2d", extensions: [], shaderPrecision: null },
      pinnedEnvironment: canvas,
    },
    frame: {
      width: 64,
      height: 64,
      devicePixelRatio: 1,
      outputColorSpace: "srgb",
      alpha: "opaque",
      clock: { mode: "fixed-step", framesPerSecond: 60, captureFrames: [0, 30] },
    },
    reproducibility,
    intentApproval: {
      status: "approved",
      approvedBy: "artist-synthetic",
      approvedAt: T0,
      intentDigest: null,
      evidenceDigest: fake("approval"),
      sampleDigest: null,
    },
    outputs: [
      {
        name: "preview",
        mediaType: "image/png",
        encodedDigest: fake("png"),
        rgbaDigest: fake("pixels-0"),
        width: 64,
        height: 64,
        frame: 0,
        environment: canvas,
      },
    ],
    ipfs: { bundleCid: null, metadataCid: null, layout: null },
    token: null,
    mint: null,
    rights: {
      subject: null,
      graphDigest: null,
      policyVersion: null,
      license: null,
      uses: [],
    },
    provenance: {
      createdBy: "fixture-author",
      createdAt: T0,
      evidenceClass: "synthetic",
      parents: [],
    },
    verification: [],
    privateProofs: [{ kind: "artist-agreement", commitment: fake("salted agreement") }],
  };
}

const frames = [
  { frame: 0, rgbaDigest: fake("pixels-0") },
  { frame: 30, rgbaDigest: fake("pixels-30") },
];

export function buildFixtures(): Record<string, ArtworkManifest> {
  const frozen = base("frozen", {
    class: "frozen",
    guarantee: "Frames 0 and 30 have these exact pixels in the pinned environment.",
    checkpoints: frames,
  });

  const bounded = base("bounded", {
    class: "bounded-visual",
    guarantee: "Antialiasing may differ slightly between graphics stacks.",
    checkpoints: frames,
    maxChannelDelta: 4,
    maxChangedPixelRatio: 0.01,
  });

  const interactive = base("interactive", {
    class: "interactive",
    guarantee: "The same pointer path leaves the same marks.",
    traceDigest: fake("trace"),
    checkpoints: [
      { event: 0, stateDigest: fake("state-0") },
      { event: 5, stateDigest: fake("state-5") },
    ],
  });
  interactive.externalInputs = [
    { name: "pointer", kind: "pointer", digest: fake("trace"), purpose: "Drawing" },
  ];

  const variable = base("variable", {
    class: "variable",
    guarantee: "Every viewing differs. The horizon never moves.",
    varies: ["Cloud positions follow the viewer's clock and unseeded randomness."],
    invariants: [{ id: "horizon-row", statement: "Row 32 is the ground color." }],
    expectedVariation: { samples: 32, minDistinct: 24 },
  });
  variable.externalInputs = [
    { name: "clock", kind: "clock", digest: null, purpose: "Cloud drift" },
  ];
  variable.seed = {
    source: "none",
    input: null,
    mapping: null,
    seed32: null,
    streams: [{ name: "math.random", algorithm: "engine-defined", seeding: "unseeded" }],
  };
  variable.frame.clock.mode = "realtime";
  variable.runtime.pinnedEnvironment = null;

  const released = base("released", structuredClone(frozen.reproducibility));
  released.status = "released";
  released.ipfs.bundleCid = `b${"a".repeat(58)}`;
  released.ipfs.layout = {
    cidVersion: 1,
    codec: "dag-pb",
    hash: "sha2-256",
    chunker: "size-262144",
    rawLeaves: true,
    maxLinks: 174,
  };
  released.rights = {
    subject: released.artwork.projectId,
    graphDigest: fake("rights graph"),
    policyVersion: "rights-policy/synthetic",
    license: null,
    uses: [
      {
        purpose: "display",
        outcome: "eligible",
        evaluatedAt: T0,
        validUntil: "2026-06-01T00:00:00.000Z",
        obligations: [
          { node: released.artwork.projectId, kind: "attribution", text: "Synthetic Artist" },
        ],
      },
    ],
  };

  const minted = base("minted", structuredClone(frozen.reproducibility));
  minted.status = "minted";
  minted.ipfs.bundleCid = `b${"a".repeat(58)}`;
  minted.ipfs.layout = {
    cidVersion: 1,
    codec: "dag-pb",
    hash: "sha2-256",
    chunker: "size-262144",
    rawLeaves: true,
    maxLinks: 174,
  };
  // The example that was approved, before this token existed.
  minted.intentApproval.sampleDigest = sampleDigest(minted);
  minted.seed.source = "token-hash";
  minted.token = {
    tokenId: "115792089237316195423570985008687907853269984665640564039457584007913129639935",
    tokenHash: HASH,
  };
  minted.mint = {
    chainId: 84532,
    contract: `0x${"11".repeat(20)}`,
    transaction: `0x${"22".repeat(32)}`,
    blockNumber: 1000,
    blockHash: `0x${"33".repeat(32)}`,
  };
  minted.verification = [
    {
      kind: "reproduction",
      verifiedBy: "fixture-verifier",
      verifiedAt: T0,
      recipeDigest: "",
      outcome: "pass",
      evidenceDigest: fake("replay"),
    },
  ];
  reseal(minted);

  // A later record corrects the title of a work already minted. The token is untouched.
  const corrected = structuredClone(minted);
  corrected.id = "art_synthetic-minted-corrected";
  corrected.artwork.title = "Synthetic minted study (corrected title)";
  corrected.provenance.createdAt = "2026-02-01T00:00:00.000Z";
  corrected.provenance.parents = [
    { manifestId: minted.id, digest: manifestDigest(minted), relation: "supersedes" },
  ];

  return Object.fromEntries(
    Object.entries({ frozen, bounded, interactive, variable, released, minted, corrected }).map(
      ([k, m]) => [k, reseal(m)],
    ),
  );
}

if (import.meta.main) {
  const dir = new URL("../fixtures/", import.meta.url);
  const digests: Record<string, unknown> = {};
  for (const [name, m] of Object.entries(buildFixtures())) {
    writeFileSync(new URL(`valid/${name}.json`, dir), serializeManifest(m));
    digests[name] = {
      recipe: recipeDigest(m),
      intent: intentDigest(m),
      sample: sampleDigest(m),
      token: tokenIdentity(m),
      manifest: manifestDigest(m),
    };
  }
  writeFileSync(new URL("digests.json", dir), `${JSON.stringify(digests, null, 2)}\n`);
}
