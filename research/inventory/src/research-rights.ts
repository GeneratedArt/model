import {
  prepareRights,
  RIGHTS_PURPOSES,
  type Purpose,
  type RightsGraph,
} from "../../../governance/rights/src/index.ts";
import { driveRights } from "../../../governance/revocation-replay/src/ports.ts";
import type { Authority, GrantRef } from "../../../governance/revocation-replay/src/journal.ts";
import type { RightsPort } from "../../../packages/ingest-drive/src/rights.ts";

export const TOPICS = [
  "artistic-techniques",
  "generative-algorithms",
  "mathematics",
  "graphics",
  "creative-coding",
  "art-history",
  "architecture",
  "sensor-data",
  "machine-learning",
  "platform-engineering",
] as const;
export type Topic = (typeof TOPICS)[number];

export interface ResearchBinding {
  readonly fileId: string;
  readonly revision: string;
  readonly rightsNode: string;
  readonly topic: Topic;
  readonly decisions: Readonly<Partial<Record<Purpose, string>>>;
}

/** Source-to-policy mappings are operator input, and only apply to the exact approved revision. */
export function researchRights(options: {
  graph: RightsGraph;
  authority: Authority;
  scope: string;
  bindings: readonly ResearchBinding[];
}) {
  const prepared = prepareRights(options.graph);
  const byVersion = new Map<string, ResearchBinding>();
  const key = (fileId: string, revision: string) => JSON.stringify([fileId, revision]);
  for (const binding of options.bindings) {
    const identity = key(binding.fileId, binding.revision);
    if (byVersion.has(identity)) throw new Error("duplicate_research_binding");
    byVersion.set(identity, structuredClone(binding));
  }
  const bindingOf = (file: string, revision: string) => byVersion.get(key(file, revision));
  const lookup = (subject: string, revision: string, operation: string): GrantRef | null => {
    const purpose = RIGHTS_PURPOSES.find((name) => name === operation);
    if (purpose === undefined) return null;
    const decision = bindingOf(subject, revision)?.decisions[purpose];
    return decision === undefined
      ? null
      : { subject, revision, purpose, scope: options.scope, decision };
  };
  const base: RightsPort = {
    decide({ fileId, revision, purpose: operation, at }) {
      const purpose = RIGHTS_PURPOSES.find((name) => name === operation);
      const projectNode = revision === null ? undefined : bindingOf(fileId, revision)?.rightsNode;
      if (projectNode === undefined || purpose === undefined)
        return { outcome: "denied", policyVersion: "research-binding/1", validUntil: null };
      return prepared.decide({ subject: projectNode, purpose, at });
    },
  };
  const current = driveRights(base, options.authority, lookup);
  const rights: RightsPort = {
    decide(request) {
      const decision = current.decide(request);
      const storage = current.decide({ ...request, purpose: "store" });
      if (storage.outcome !== "eligible") return { ...decision, outcome: "denied" };
      const validUntil =
        [decision.validUntil, storage.validUntil].filter((time) => time !== null).sort()[0] ?? null;
      return { ...decision, validUntil };
    },
  };
  return {
    rights,
    lookup,
    topic: (fileId: string, revision: string) => bindingOf(fileId, revision)?.topic ?? null,
  };
}
