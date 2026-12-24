import type { ApprovalClass, Risk, Schema } from "../../core/contracts/index.ts";

export const DESCRIPTOR_SCHEMA_VERSION = 1;

/** The kind of thing that bounds a call. */
export type ScopeClass = "project" | "account" | "zone" | "resource";

/**
 * One tool as an agent sees it. An `OperationDescriptor` says what the provider is asked, and
 * a tool names the operations it may cause. Its risk is set here, by whoever registers it. The
 * caller, the model and the HTTP verb have no say.
 */
export interface ToolDescriptor {
  readonly schemaVersion: number;
  readonly id: string;
  /** Rises whenever the meaning, a schema, the risk or the mapping changes. */
  readonly version: number;
  readonly description: string;
  readonly inputSchema: Schema;
  /** Describes `data` of the outcome. The registry adds the common envelope. */
  readonly outputSchema: Schema;
  /** Provider operations this tool may cause. Empty only for a local algorithm. */
  readonly transportOpIds: readonly string[];
  /** Names the algorithm when nothing is asked of the provider. */
  readonly localAlgorithm: string | null;
  readonly scopeClass: ScopeClass;
  readonly risk: Risk;
  readonly approvalClass: ApprovalClass;
  /** `false` withdraws a tool. `true` alone enables nothing. See `Registry.availability`. */
  readonly enabled: boolean;
}
