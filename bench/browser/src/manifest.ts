import type { ArtworkManifest } from "@generatedart/artwork-manifest";
import { bundleDigest, recipeDigest } from "@generatedart/artwork-manifest";
import { sha256 } from "@generatedart/contracts";

const KINDS = {
  html: ["document", "text/html"],
  js: ["code", "text/javascript"],
  ttf: ["font", "font/ttf"],
  png: ["texture", "image/png"],
} as const;

/** Manifest entries for a set of files. A type the benches do not use is an error. */
export function describeFiles(files: ReadonlyMap<string, Uint8Array>) {
  return [...files]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, bytes]) => {
      const extension = path.split(".").at(-1) ?? "";
      if (!(extension in KINDS)) throw new RangeError("unknown file type");
      const kind = KINDS[extension as keyof typeof KINDS];
      return {
        path,
        digest: sha256(bytes),
        byteLength: bytes.byteLength,
        mediaType: kind[1],
        role: path.startsWith("vendor/") ? ("library" as const) : kind[0],
      };
    });
}

function bundleOf(files: ReadonlyMap<string, Uint8Array>) {
  const [first, ...rest] = describeFiles(files);
  if (!first) throw new RangeError("a work needs files");
  return { digest: bundleDigest([first, ...rest]), files: [first, ...rest] as [typeof first] };
}

/** The recipe that was really run, built from the bytes served and not from the claim. */
export function recipeAsRun(
  manifest: ArtworkManifest,
  files: ReadonlyMap<string, Uint8Array>,
): string {
  return recipeDigest({ ...manifest, bundle: { ...manifest.bundle, ...bundleOf(files) } });
}

export interface SyntheticWork {
  name: string;
  title: string;
  createdBy: string;
  files: ReadonlyMap<string, Uint8Array>;
  dependencies: ArtworkManifest["dependencies"];
  renderer: ArtworkManifest["runtime"]["renderer"];
  graphicsApi: ArtworkManifest["runtime"]["requires"]["graphicsApi"];
  width: number;
  height: number;
  devicePixelRatio: number;
  clock: ArtworkManifest["frame"]["clock"]["mode"];
  captureFrames: number[];
  promise: ArtworkManifest["reproducibility"];
}

/** A draft manifest for a synthetic bench work, with no seed and no rights decided. */
export function syntheticManifest(work: SyntheticWork): ArtworkManifest {
  return {
    schema: "ArtworkManifest",
    schemaVersion: 1,
    id: `art_${work.name}`,
    status: "draft",
    artwork: { artistId: "artist-synthetic", projectId: work.name, title: work.title },
    source: {
      repository: "GeneratedArt/model",
      repositoryId: null,
      commit: null,
      tag: null,
      tree: null,
    },
    bundle: { ...bundleOf(work.files), entrypoint: "index.html", archiveDigest: null },
    dependencies: work.dependencies,
    externalInputs: [],
    seed: { source: "none", input: null, mapping: null, seed32: null, streams: [] },
    parameters: [],
    runtime: {
      renderer: work.renderer,
      requires: { graphicsApi: work.graphicsApi, extensions: [], shaderPrecision: null },
      pinnedEnvironment: null,
    },
    frame: {
      width: work.width,
      height: work.height,
      devicePixelRatio: work.devicePixelRatio,
      outputColorSpace: "srgb",
      alpha: "opaque",
      clock: {
        mode: work.clock,
        framesPerSecond: work.clock === "fixed-step" ? 60 : null,
        captureFrames: [...work.captureFrames],
      },
    },
    reproducibility: structuredClone(work.promise),
    intentApproval: {
      status: "pending",
      approvedBy: null,
      approvedAt: null,
      intentDigest: null,
      evidenceDigest: null,
      sampleDigest: null,
    },
    outputs: [],
    ipfs: { bundleCid: null, metadataCid: null, layout: null },
    token: null,
    mint: null,
    rights: {
      subject: null,
      graphDigest: null,
      policyVersion: null,
      license: null,
      attribution: null,
      aiDisclosure: null,
      uses: [],
    },
    provenance: {
      createdBy: work.createdBy,
      createdAt: "2026-12-24T00:00:00.000Z",
      evidenceClass: "synthetic",
      parents: [],
    },
    verification: [],
    privateProofs: [],
  };
}
