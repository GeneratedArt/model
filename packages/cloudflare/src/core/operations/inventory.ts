import type { Sha256 } from "@generatedart/contracts";
import type { OperationDescriptor } from "../contracts/index.ts";
import type { OperationManifest } from "./manifest.ts";

/** What the inventory needs to know of a tool. The descriptors of the registry have it. */
export interface NamedTool {
  readonly id: string;
  readonly transportOpIds: readonly string[];
  readonly localAlgorithm: string | null;
}

export interface OperationInventory {
  readonly schema: "OperationInventory";
  readonly version: 1;
  readonly manifestDigest: Sha256;
  /** Disabled operations too, with the reason. `tools` are the IDs of the tools that name it. */
  readonly operations: readonly (OperationDescriptor & { readonly tools: readonly string[] })[];
  readonly tools: readonly {
    readonly id: string;
    readonly localAlgorithm: string | null;
    /** Operations that no manifest entry describes, so the tool cannot ask for them. */
    readonly missing: readonly string[];
    readonly disabled: readonly string[];
  }[];
}

/** Everything that can be called, by which tool, and what is off and why. For machines. */
export function inventory(
  manifest: OperationManifest,
  tools: readonly NamedTool[],
): OperationInventory {
  const operations = manifest.list().map(({ descriptor }) => descriptor);
  const byId = new Map(operations.map((one) => [one.id, one]));
  return {
    ...{ schema: "OperationInventory", version: 1, manifestDigest: manifest.digest },
    operations: operations.map((one) => ({
      ...one,
      tools: tools
        .filter(({ transportOpIds }) => transportOpIds.includes(one.id))
        .map(({ id }) => id)
        .toSorted(),
    })),
    tools: tools
      .map(({ id, localAlgorithm, transportOpIds }) => ({
        ...{ id, localAlgorithm },
        missing: transportOpIds.filter((name) => !byId.has(name)).toSorted(),
        disabled: transportOpIds
          .filter((name) => (byId.get(name)?.disabledReason ?? null) !== null)
          .toSorted(),
      }))
      .toSorted((a, b) => (a.id < b.id ? -1 : 1)),
  };
}
