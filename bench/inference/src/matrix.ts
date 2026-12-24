import type { Sha256 } from "@generatedart/contracts";
import type { Route, Runtime } from "@generatedart/gateway";
import { scalesWithContext } from "./workload.ts";

export type Quantization = "4bit" | "8bit" | "reference";
export type Phase = "cold" | "warm";

/** Facts that must be frozen before a candidate may run. Null means not yet established. */
export interface Candidate {
  readonly id: string;
  readonly routes: readonly [Route, ...Route[]];
  readonly revision: string | null;
  readonly license: string | null;
  /** Digest per quantization actually present. A missing entry is not approved. */
  readonly weights: Readonly<Partial<Record<Quantization, Sha256>>>;
  readonly runtimes: readonly Runtime[] | null;
  readonly contextTokens: number | null;
}

export interface Cell {
  readonly candidate: string;
  /** Selects the workload. */
  readonly route: Route;
  readonly runtime: Runtime;
  readonly quantization: Quantization;
  readonly contextTokens: number;
  readonly concurrency: number;
  readonly phase: Phase;
}

export type BlockReason =
  | "hardware_not_authorized"
  | "model_not_frozen"
  | "weights_not_approved"
  | "runtime_not_installed"
  | "runtime_not_supported"
  | "context_not_supported"
  | "context_not_exercised"
  /** The probe is the same as for the candidate's first route, so running it adds nothing. */
  | "same_workload_as_first_route"
  | "cold_start_not_controllable";

/** The exact model a cell is about. */
export interface Pinned {
  readonly revision: string;
  readonly weightsDigest: Sha256;
}

export interface PlannedCell {
  readonly cell: Cell;
  /** Null until frozen. Only a synthetic session may run without it. */
  readonly pinned: Pinned | null;
  /** Empty when the cell can run. */
  readonly blocked: readonly BlockReason[];
}

export interface HostCapability {
  /** Set by the operator for this exact machine. Detection is not authorization. */
  readonly authorized: boolean;
  readonly runtimes: readonly Runtime[];
  /** Whether the harness can restart the runtime, which a cold measurement needs. */
  readonly canRestart: boolean;
}

export const CONTEXTS = [4096, 16384, 32768] as const;
export const CONCURRENCIES = [1, 2, 4] as const;
export const QUANTIZATIONS = ["4bit", "8bit", "reference"] as const;
export const CANDIDATE_RUNTIMES = ["mlx-lm", "llama.cpp", "transformers", "vllm"] as const;

export const cellId = (cell: Cell): string =>
  [
    cell.candidate,
    cell.route,
    cell.runtime,
    cell.quantization,
    `${cell.contextTokens}ctx`,
    `c${cell.concurrency}`,
    cell.phase,
  ].join("/");

/** Every combination, with every reason a combination cannot run. None is left out. */
export function planMatrix(candidates: readonly Candidate[], host: HostCapability): PlannedCell[] {
  return candidates.flatMap((candidate) =>
    candidate.routes.flatMap((route) =>
      CANDIDATE_RUNTIMES.flatMap((runtime) =>
        QUANTIZATIONS.flatMap((quantization) =>
          CONTEXTS.flatMap((contextTokens) =>
            CONCURRENCIES.flatMap((concurrency) =>
              (["cold", "warm"] as const).map((phase) => {
                const { revision, license, runtimes, weights } = candidate;
                const weightsDigest = weights[quantization];
                const frozen =
                  revision !== null &&
                  license !== null &&
                  runtimes !== null &&
                  candidate.contextTokens !== null;
                const rules: [boolean, BlockReason][] = [
                  [!host.authorized, "hardware_not_authorized"],
                  [!frozen, "model_not_frozen"],
                  [weightsDigest === undefined, "weights_not_approved"],
                  [!host.runtimes.includes(runtime), "runtime_not_installed"],
                  [runtimes !== null && !runtimes.includes(runtime), "runtime_not_supported"],
                  [
                    candidate.contextTokens !== null && contextTokens > candidate.contextTokens,
                    "context_not_supported",
                  ],
                  [
                    contextTokens > CONTEXTS[0] && !scalesWithContext(route),
                    "context_not_exercised",
                  ],
                  [route !== candidate.routes[0], "same_workload_as_first_route"],
                  [phase === "cold" && !host.canRestart, "cold_start_not_controllable"],
                ];
                return {
                  cell: {
                    candidate: candidate.id,
                    route,
                    runtime,
                    quantization,
                    contextTokens,
                    concurrency,
                    phase,
                  },
                  pinned:
                    revision === null || weightsDigest === undefined
                      ? null
                      : { revision, weightsDigest },
                  blocked: rules.filter(([applies]) => applies).map(([, reason]) => reason),
                };
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

const unfrozen = (id: string, ...routes: [Route, ...Route[]]): Candidate => ({
  id,
  routes,
  revision: null,
  license: null,
  weights: {},
  runtimes: null,
  contextTokens: null,
});

/**
 * The candidates named in #12. Nothing about them has been verified, so every cell is
 * blocked until revision, licence, weight digests, runtimes and context are frozen.
 */
export const CANDIDATES: readonly Candidate[] = [
  unfrozen("qwen3-coder-30b-a3b", "code", "creative_code", "shader"),
  unfrozen("qwen3.5-9b", "code", "research"),
  unfrozen("deepseek-r1-distill-qwen-14b", "reasoning"),
  unfrozen("qwen3-vl-8b", "vision"),
  unfrozen("qwen3-embedding", "embedding"),
  unfrozen("qwen3-reranker", "reranking"),
];
