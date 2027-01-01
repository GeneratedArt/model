import { sha256 } from "../../contracts/src/index.ts";
import { recipeDigest } from "./digests.ts";
import { type ArtworkManifest } from "./generated/manifest.ts";
import { validateManifest } from "./validate.ts";

/** Recheck the supplied, already decoded file tree against the declared recipe. */
export function verifyBundle(
  input: ArtworkManifest,
  files: ReadonlyMap<string, string | Uint8Array>,
) {
  const manifest = validateManifest(input);
  if (files.size !== manifest.bundle.files.length)
    return { status: "refused" as const, reason: "file_set_differs" };
  for (const { path, digest, byteLength } of manifest.bundle.files) {
    const file = files.get(path);
    if (file === undefined) return { status: "refused" as const, reason: "file_set_differs" };
    const size = typeof file === "string" ? Buffer.byteLength(file) : file.byteLength;
    if (size !== byteLength || sha256(file) !== digest)
      return { status: "refused" as const, reason: "file_bytes_differ" };
  }
  return { status: "verified" as const, recipe: recipeDigest(manifest) };
}
