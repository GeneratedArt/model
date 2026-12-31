import { isPlainObject } from "@generatedart/contracts";
import { MANIFEST, type OperationManifest } from "../../core/operations/index.ts";
import type { Evaluation } from "./evaluate.ts";
import type { Subject } from "./subject.ts";

/** A capability may be unavailable even when the suite has no case for it. */
export function unavailableOperations(subject: Subject, manifest: OperationManifest = MANIFEST) {
  const descriptors = new Map(manifest.list().map(({ descriptor }) => [descriptor.id, descriptor]));
  return [...subject.tools.values()].flatMap(({ name: tool, operations }) =>
    operations.flatMap((id) => {
      const descriptor = descriptors.get(id);
      if (descriptor === undefined)
        return [{ tool, id, state: "missing", reason: "operation is absent from the manifest" }];
      if (descriptor.disabledReason === null) return [];
      return [{ tool, id, state: "disabled", reason: descriptor.disabledReason }];
    }),
  );
}

/** Only the public CLI emits case-level diagnostics. These never change the score. */
export function failureDetails(evaluation: Evaluation) {
  const wrong = new Set(evaluation.scored.wrong);
  return evaluation.results.flatMap((result) => {
    if (!wrong.has(result.id) || result.state !== "failed" || !isPlainObject(result.answer))
      return [];
    const code = result.answer["code"];
    const status = result.answer["status"];
    if (typeof code !== "string" || typeof status !== "string") return [];
    return [{ id: result.id, status, code, requests: result.cost.requests }];
  });
}
