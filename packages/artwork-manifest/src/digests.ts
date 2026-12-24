import { sha256, structuredDigest } from "@generatedart/contracts";
import type { ArtworkManifest, BundleFile } from "./generated/manifest.ts";

const byName = <T extends { name: string }>(items: T[]): T[] =>
  [...items].sort((a, b) => (a.name < b.name ? -1 : 1));

/** Digest of a file tree. File order in the manifest does not matter. */
export function bundleDigest(files: Pick<BundleFile, "path" | "digest" | "byteLength">[]): string {
  const tree = files.map((f) => [f.path, f.digest, f.byteLength] as const);
  return structuredDigest(
    "artwork-bundle/v1",
    tree.sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/**
 * Everything that determines what the work draws. Output files, IPFS addresses, chain
 * records, rights and reviews are left out, so re-encoding a PNG cannot change it.
 */
export function recipeDigest(m: ArtworkManifest): string {
  return structuredDigest("artwork-recipe/v1", {
    bundle: bundleDigest(m.bundle.files),
    entrypoint: m.bundle.entrypoint,
    dependencies: byName(m.dependencies),
    externalInputs: byName(m.externalInputs),
    seed: { ...m.seed, streams: byName(m.seed.streams) },
    parameters: byName(m.parameters),
    runtime: m.runtime,
    frame: m.frame,
  });
}

/** The promise without the pixels or states that one seed happened to give. */
function promiseForEveryToken(m: ArtworkManifest): unknown {
  const r = m.reproducibility;
  switch (r.class) {
    case "frozen":
    case "bounded-visual":
      return { ...r, checkpoints: r.checkpoints.map(({ frame }) => ({ frame })) };
    case "interactive":
      return { ...r, checkpoints: r.checkpoints.map(({ event }) => ({ event })) };
    case "variable":
      return r;
  }
}

/**
 * What the artist approves: this project's recipe with its reproducibility promise.
 *
 * A work seeded by its token is approved once, before anyone knows the token hashes. So the
 * approval covers how a hash becomes a picture, and not one hash or the picture it gave.
 */
export function intentDigest(m: ArtworkManifest): string {
  const perToken = m.seed.source === "sample" || m.seed.source === "token-hash";
  const seed = perToken
    ? { ...m.seed, source: "token-hash" as const, input: null, seed32: null }
    : m.seed;
  return structuredDigest("artwork-intent/v3", {
    artist: m.artwork.artistId,
    project: m.artwork.projectId,
    recipe: recipeDigest({ ...m, seed }),
    reproducibility: perToken ? promiseForEveryToken(m) : m.reproducibility,
  });
}

/**
 * Identity of a minted token, or null before mint. It uses the full token hash, so two
 * tokens whose hashes share a seed prefix stay different works.
 */
export function tokenIdentity(m: ArtworkManifest): string | null {
  if (m.mint === null || m.token === null) return null;
  return structuredDigest("artwork-token/v1", {
    chainId: m.mint.chainId,
    contract: m.mint.contract,
    tokenId: m.token.tokenId,
    tokenHash: m.token.tokenHash,
  });
}

export function manifestDigest(m: ArtworkManifest): string {
  return structuredDigest("artwork-manifest/v1", m);
}

/** Digest of decoded pixels: 8-bit RGBA rows, top to bottom, alpha not premultiplied. */
export function rasterDigest(width: number, height: number, rgba: Uint8Array): string {
  if (rgba.byteLength !== width * height * 4) {
    throw new RangeError("pixel data does not match the dimensions");
  }
  const header = new TextEncoder().encode(`generatedart:raster/v1\n${width}x${height}\n`);
  const bytes = new Uint8Array(header.length + rgba.length);
  bytes.set(header);
  bytes.set(rgba, header.length);
  return sha256(bytes);
}

/**
 * The example an artist was looking at when approving a work seeded by its token: its hash,
 * its seed and the digests of its pixels or states, all of which `intentDigest` leaves out.
 */
export function sampleDigest(m: ArtworkManifest): string {
  return structuredDigest("artwork-sample/v1", {
    recipe: recipeDigest(m),
    reproducibility: m.reproducibility,
  });
}
