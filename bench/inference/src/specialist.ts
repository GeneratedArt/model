import { sha256, type Sha256 } from "@generatedart/contracts";
import type { GatewayResult, OperationInput } from "@generatedart/gateway";
import type { BenchTask } from "./workload.ts";

export interface SpecialistFixture {
  readonly fixtureDigest: Sha256;
  readonly rubricDigest: Sha256;
  readonly input: Extract<OperationInput, { operation: "generate" | "inspect_image" }>;
}

export interface SpecialistObservation {
  readonly fixtureDigest: Sha256;
  readonly rubricDigest: Sha256;
  readonly outputDigest: Sha256;
  readonly evidenceClass: GatewayResult["evidenceClass"];
  readonly accepted: boolean;
  readonly criticalFailure: boolean;
  readonly codeValid: boolean | null;
  readonly intentFidelity: number | null;
}

/** Binds a held-out task to observations from the trusted evaluator or sandbox owner. */
export function specialistTask(
  fixture: SpecialistFixture,
  inspect: (fixture: SpecialistFixture, output: string) => SpecialistObservation | null,
  options: { readonly requiresCode: boolean; readonly minimumFidelity: number },
) {
  const snapshot = structuredClone(fixture);
  const { minimumFidelity, requiresCode } = options;
  if (!(minimumFidelity >= 0 && minimumFidelity <= 1))
    throw new RangeError("invalid fidelity floor");
  return {
    input: structuredClone(snapshot.input),
    accept(result: Pick<GatewayResult, "output" | "evidenceClass">) {
      if (result.output.kind !== "text" || result.output.finish === "refusal") return false;
      const observation = inspect(structuredClone(snapshot), result.output.text);
      return (
        observation !== null &&
        observation.fixtureDigest === snapshot.fixtureDigest &&
        observation.rubricDigest === snapshot.rubricDigest &&
        observation.outputDigest === sha256(result.output.text) &&
        observation.evidenceClass === result.evidenceClass &&
        (observation.accepted as unknown) === true &&
        (observation.criticalFailure as unknown) === false &&
        (!requiresCode || observation.codeValid === true) &&
        observation.intentFidelity !== null &&
        observation.intentFidelity >= minimumFidelity &&
        observation.intentFidelity <= 1
      );
    },
  } satisfies BenchTask;
}
