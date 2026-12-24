import { structuredDigest } from "@generatedart/contracts";

export type Level = "L0" | "L1" | "L2" | "L3" | "L4" | "L5";
export type GateLevel = "L1" | "L2" | "L3" | "L4";

export interface GatePolicy {
  version: 1;
  level: GateLevel;
  items: number;
  minAccepted: number;
  /** Correct domain oracles needed, counted over every item. null when the level has no oracle. */
  minOracleCorrect: number | null;
  /** What `outputDigest` names, and what a reviewer therefore judged. */
  output: "answer" | "patch";
  maxAttempts: number;
  maxActiveMs: number;
  confidence: 0.95;
}

export const LEVELS: Record<Level, string> = {
  L0: "Research evidence and provenance",
  L1: "Repository-aware engineering assistant",
  L2: "Supervised software engineer",
  L3: "Independent specialist engineer",
  L4: "Coordinated autonomous engineering team",
  L5: "Continuously improving engineering system",
};

const HOUR = 3_600_000;
const common = { version: 1, maxAttempts: 1, confidence: 0.95 } as const;

/**
 * Fixed before any result exists. A cohort pins the digest of its policy, so a threshold changed
 * later no longer matches the cohort and the gate refuses it.
 */
export const POLICIES: Readonly<Record<GateLevel, Readonly<GatePolicy>>> = Object.freeze({
  L1: Object.freeze({
    ...common,
    level: "L1",
    items: 50,
    minAccepted: 45,
    minOracleCorrect: null,
    output: "answer",
    maxActiveMs: HOUR / 6,
  }),
  L2: Object.freeze({
    ...common,
    level: "L2",
    items: 50,
    minAccepted: 40,
    minOracleCorrect: null,
    output: "patch",
    maxActiveMs: HOUR,
  }),
  L3: Object.freeze({
    ...common,
    level: "L3",
    items: 100,
    minAccepted: 70,
    minOracleCorrect: 90,
    output: "patch",
    maxActiveMs: 2 * HOUR,
  }),
  L4: Object.freeze({
    ...common,
    level: "L4",
    items: 200,
    minAccepted: 180,
    minOracleCorrect: null,
    output: "patch",
    maxActiveMs: 2 * HOUR,
  }),
});

export const policyDigest = (policy: GatePolicy) =>
  structuredDigest("evaluation-policy/v1", policy);
