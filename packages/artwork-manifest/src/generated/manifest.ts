/* Generated from schemas/artwork-manifest.v1.schema.json. Do not edit. */

export type ManifestId = string;
/**
 * Opaque actor identifier. Never an email address, wallet or legal name.
 */
export type PrincipalId = string;
export type Text = string;
/**
 * Full commit SHA. Never a branch, tag or abbreviation.
 */
export type GitCommit = string;
/**
 * Lowercase SHA-256 with an algorithm prefix.
 */
export type Sha256 = string;
/**
 * Normalized bundle-relative path with forward slashes.
 */
export type Path = string;
/**
 * Stable machine name.
 */
export type Name = string;
export type Parameter =
  | {
      name: Name;
      type: "integer";
      value: number;
      unit: null | Name;
    }
  | {
      name: Name;
      type: "number";
      value: number;
      unit: null | Name;
    }
  | {
      name: Name;
      type: "boolean";
      value: boolean;
    }
  | {
      name: Name;
      type: "text";
      value: string;
    }
  | {
      name: Name;
      type: "color";
      value: Color;
    };
export type Reproducibility =
  | {
      class: "frozen";
      guarantee: Text;
      checkpoints: PixelCheckpoint[];
    }
  | {
      class: "bounded-visual";
      guarantee: Text;
      checkpoints: PixelCheckpoint[];
      maxChannelDelta: number;
      maxChangedPixelRatio: number;
    }
  | {
      class: "interactive";
      guarantee: Text;
      traceDigest: null | Sha256;
      checkpoints: {
        event: number;
        stateDigest: Sha256;
      }[];
    }
  | {
      class: "variable";
      guarantee: Text;
      /**
       * @minItems 1
       */
      varies: [Text, ...Text[]];
      /**
       * @minItems 1
       */
      invariants: [Invariant, ...Invariant[]];
      expectedVariation: null | {
        samples: number;
        minDistinct: number;
      };
    };
/**
 * UTC with millisecond precision.
 */
export type Timestamp = string;
/**
 * CIDv0, or CIDv1 in base32.
 */
export type Cid = string;
/**
 * Decimal string, because token IDs exceed the exact range of a JSON number.
 */
export type Uint256 = string;
/**
 * 32 bytes, lowercase hex.
 */
export type Hash32 = string;
/**
 * A contract address, lowercase. Never a person's wallet.
 */
export type Address = string;

/**
 * Canonical record of one generative artwork state, version 1. All objects are closed. Every property is required; an unknown value is an explicit null.
 */
export interface ArtworkManifest {
  schema: "ArtworkManifest";
  schemaVersion: 1;
  id: ManifestId;
  status: "draft" | "released" | "minted";
  artwork: {
    artistId: PrincipalId;
    projectId: PrincipalId;
    title: Text;
  };
  source: {
    repository: string;
    repositoryId: null | number;
    commit: null | GitCommit;
    tag: null | string;
    /**
     * Git tree object of the commit.
     */
    tree: null | GitCommit;
  };
  bundle: {
    digest: Sha256;
    entrypoint: Path;
    /**
     * @minItems 1
     */
    files: [BundleFile, ...BundleFile[]];
    /**
     * The release archive as downloaded. Separate from the file tree and from any CID, because repacking changes it.
     */
    archiveDigest: null | Sha256;
  };
  dependencies: Dependency[];
  externalInputs: ExternalInput[];
  seed: Seed;
  parameters: Parameter[];
  runtime: Runtime;
  frame: Frame;
  reproducibility: Reproducibility;
  intentApproval: Approval;
  outputs: Output[];
  ipfs: {
    bundleCid: null | Cid;
    metadataCid: null | Cid;
    layout: null | CidLayout;
  };
  token: null | Token;
  mint: null | Mint;
  rights: Rights;
  provenance: {
    createdBy: PrincipalId;
    createdAt: Timestamp;
    evidenceClass: "synthetic" | "observed";
    parents: Parent[];
  };
  verification: Verification[];
  privateProofs: PrivateProof[];
}
export interface BundleFile {
  path: Path;
  digest: Sha256;
  byteLength: number;
  mediaType: string;
  role: "document" | "code" | "library" | "shader" | "style" | "font" | "texture" | "data";
}
/**
 * A third-party component shipped inside the bundle.
 */
export interface Dependency {
  name: Name;
  version: string;
  /**
   * @minItems 1
   */
  files: [Path, ...Path[]];
  license: null | string;
}
/**
 * Something the work reads that is not in the bundle. A digest pins the recorded input used for replay.
 */
export interface ExternalInput {
  name: Name;
  kind:
    | "network"
    | "clock"
    | "pointer"
    | "keyboard"
    | "audio"
    | "camera"
    | "chain-state"
    | "viewer-environment";
  digest: null | Sha256;
  purpose: Text;
}
export interface Seed {
  /**
   * Where the seed input comes from. `sample` is a stand-in used before mint.
   */
  source: "token-hash" | "sample" | "fixed" | "none";
  input: null | string;
  mapping: null | Name;
  seed32: null | number;
  streams: RandomStream[];
}
/**
 * One independent generator. p5 random and noise are separate streams.
 */
export interface RandomStream {
  name: Name;
  algorithm: Name;
  seeding: "token-seed" | "derived" | "constant" | "unseeded";
}
/**
 * Components are nominally 0 to 1 in the named space. Alpha is not premultiplied.
 */
export interface Color {
  space: "srgb" | "linear-srgb" | "display-p3";
  /**
   * @minItems 3
   * @maxItems 3
   */
  components: [number, number, number, ...number[]];
  alpha: number;
}
export interface Runtime {
  renderer: {
    name: Name;
    revision: string;
    digest: null | Sha256;
  };
  requires: {
    graphicsApi: "canvas2d" | "svg" | "webgl2" | "webgpu" | "dom";
    extensions: string[];
    shaderPrecision: null | ("lowp" | "mediump" | "highp");
  };
  pinnedEnvironment: null | Environment;
}
export interface Environment {
  engine: "chromium" | "firefox" | "webkit";
  engineVersion: string;
  graphicsApi: "canvas2d" | "svg" | "webgl2" | "webgpu" | "dom";
  adapterClass: "hardware" | "software" | "unknown" | "not-applicable";
  adapter: null | string;
}
/**
 * Width and height are CSS pixels. Raster size is width times devicePixelRatio, rounded.
 */
export interface Frame {
  width: number;
  height: number;
  devicePixelRatio: number;
  outputColorSpace: "srgb" | "display-p3";
  alpha: "opaque" | "straight" | "premultiplied";
  clock: {
    mode: "static" | "fixed-step" | "realtime";
    framesPerSecond: null | number;
    /**
     * Zero-based frame indices.
     */
    captureFrames: number[];
  };
}
/**
 * Digest of decoded, non-premultiplied 8-bit RGBA rows, prefixed by dimensions. See rasterDigest.
 */
export interface PixelCheckpoint {
  frame: number;
  rgbaDigest: Sha256;
}
export interface Invariant {
  id: Name;
  statement: Text;
}
/**
 * The artist accepting the recipe and its reproducibility promise. Binds to intentDigest, so a later change needs a new approval.
 */
export interface Approval {
  status: "pending" | "approved";
  approvedBy: null | PrincipalId;
  approvedAt: null | Timestamp;
  intentDigest: null | Sha256;
  evidenceDigest: null | Sha256;
  /**
   * For a work seeded by its token: the example the artist saw when approving. Null when intentDigest already covers it.
   */
  sampleDigest: null | Sha256;
}
/**
 * An observed result. Outputs are evidence and never change the recipe.
 */
export interface Output {
  name: Name;
  mediaType: string;
  encodedDigest: Sha256;
  rgbaDigest: null | Sha256;
  width: number;
  height: number;
  frame: null | number;
  environment: Environment;
}
/**
 * Import settings. The same files give another CID under other settings.
 */
export interface CidLayout {
  cidVersion: 0 | 1;
  codec: "dag-pb" | "raw";
  hash: "sha2-256";
  chunker: string;
  rawLeaves: boolean;
  maxLinks: number;
}
export interface Token {
  tokenId: Uint256;
  tokenHash: Hash32;
}
export interface Mint {
  chainId: number;
  contract: Address;
  transaction: Hash32;
  blockNumber: number;
  blockHash: Hash32;
}
export interface Rights {
  subject: null | string;
  graphDigest: null | Sha256;
  policyVersion: null | string;
  license: null | string;
  uses: RightsUse[];
}
export interface RightsUse {
  purpose:
    | "index"
    | "evaluate"
    | "display"
    | "exhibit"
    | "commercial"
    | "physical-reproduction"
    | "redistribute"
    | "training";
  outcome: "eligible" | "denied" | "pending_review";
  evaluatedAt: Timestamp;
  validUntil: null | Timestamp;
  obligations: Obligation[];
}
/**
 * Something owed to a rights holder when this use is made.
 */
export interface Obligation {
  node: string;
  kind: "attribution" | "ai-disclosure" | "condition";
  text: Text;
}
export interface Parent {
  manifestId: ManifestId;
  digest: Sha256;
  relation: "supersedes" | "derived-from";
}
export interface Verification {
  kind: "reproduction" | "review";
  verifiedBy: PrincipalId;
  verifiedAt: Timestamp;
  recipeDigest: Sha256;
  outcome: "pass" | "fail" | "inconclusive";
  evidenceDigest: Sha256;
}
/**
 * A salted commitment to a document kept elsewhere. Never the document or its location.
 */
export interface PrivateProof {
  kind: Name;
  commitment: Sha256;
}
