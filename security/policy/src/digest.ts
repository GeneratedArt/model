import { structuredDigest, type Sha256 } from "@generatedart/contracts";

export { canonicalize, sha256 } from "@generatedart/contracts";

/** Contract digest in this package's own domain. */
export function digestOf(value: unknown): Sha256 {
  return structuredDigest("security/v1", value);
}
