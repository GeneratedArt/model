import { IpfsError } from "./errors.ts";
import { type GetBlock, VerifiedReader } from "./resolve.ts";

/** What one provider was asked for and gave back at one instant. */
export interface ProviderObservation {
  provider: string;
  /** Who runs it. Two endpoints of one operator fail together, so they count once. */
  operator: string;
  observedAt: string;
  /** The provider said the CID is pinned. Recorded, and never sufficient for anything. */
  acknowledged: boolean;
  /** Null when only the acknowledgement was collected and no bytes were requested. */
  getBlock: GetBlock | null;
}

export interface ProviderResult {
  provider: string;
  operator: string;
  observedAt: string;
  acknowledged: boolean;
  retrieval:
    "verified" | "incomplete" | "corrupt" | "unreachable" | "unverifiable" | "not_attempted";
  /** First error, naming the CID or path. */
  detail: string | null;
}

export interface Availability {
  status: "unavailable" | "single_source" | "redundant" | "unknown";
  verifiedOperators: string[];
  /** Repeated provider names. The repeats add nothing to the count. */
  duplicateProviders: string[];
  results: ProviderResult[];
}

function retrieve(
  getBlock: GetBlock,
  roots: readonly string[],
): Pick<ProviderResult, "retrieval" | "detail"> {
  const served = new Set<string>();
  const reader = new VerifiedReader((cid) => {
    const block = getBlock(cid);
    if (block !== undefined) served.add(cid);
    return block;
  });
  try {
    for (const root of roots) {
      if (reader.lookup(root).kind === "directory") reader.readDirectory(root);
      else reader.readFile(root);
    }
    return { retrieval: "verified", detail: null };
  } catch (error) {
    if (!(error instanceof IpfsError)) throw error;
    const corrupt = error.code === "block_mismatch" || error.code === "block_malformed";
    const missing = served.size > 0 ? "incomplete" : "unreachable";
    // Anything else, such as a sharded directory or a size limit, is our gap, not the provider's.
    const retrieval =
      error.code === "block_missing" ? missing : corrupt ? "corrupt" : "unverifiable";
    return { retrieval, detail: error.message };
  }
}

/** Names that differ only by case, outer space or invisible characters are one name. */
function nameKey(name: string): string {
  const key = name
    .normalize("NFC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  // An operator without a name cannot be told apart from another.
  if (key === "") throw new IpfsError("parameters_invalid", "empty name");
  return key;
}

/** Availability counts operators that returned every block of every root, each block hashed. */
export function assessAvailability(
  roots: readonly string[],
  observations: readonly ProviderObservation[],
): Availability {
  if (roots.length === 0) throw new IpfsError("parameters_invalid", "no roots");
  // One provider with two operators would count twice, so contradictory input is refused.
  const operators = new Map<string, string>();
  for (const observation of observations) {
    const [provider, operator] = [nameKey(observation.provider), nameKey(observation.operator)];
    if ((operators.get(provider) ?? operator) !== operator) {
      throw new IpfsError("parameters_invalid", "provider has two operators");
    }
    operators.set(provider, operator);
  }
  const results = observations.map((o): ProviderResult => ({
    provider: o.provider,
    operator: o.operator,
    observedAt: o.observedAt,
    acknowledged: o.acknowledged,
    ...(o.getBlock === null
      ? ({ retrieval: "not_attempted", detail: null } as const)
      : retrieve(o.getBlock, roots)),
  }));
  const verified = results.filter((r) => r.retrieval === "verified");
  const verifiedOperators = [...new Set(verified.map((r) => nameKey(r.operator)))].sort();
  const names = results.map((r) => nameKey(r.provider));
  const failed = results.some((r) =>
    ["incomplete", "corrupt", "unreachable"].includes(r.retrieval),
  );
  return {
    status:
      verifiedOperators.length > 1
        ? "redundant"
        : verifiedOperators.length === 1
          ? "single_source"
          : failed
            ? "unavailable"
            : "unknown",
    verifiedOperators,
    duplicateProviders: [...new Set(names.filter((n, i) => names.indexOf(n) !== i))].sort(),
    results,
  };
}
