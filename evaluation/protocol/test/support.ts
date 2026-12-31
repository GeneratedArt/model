import { sha256 } from "@generatedart/contracts";
import { cohortDigest } from "../src/index.ts";
import { evidenceDigest, CONTROLS, type Identity } from "../src/evidence.ts";

export const identity: Identity = {
  repository: "GeneratedArt/model",
  head: "a".repeat(40),
  base: "b".repeat(40),
  tree: "c".repeat(40),
  model: sha256("model"),
  runtime: sha256("runtime"),
  toolchain: sha256("toolchain"),
  generation: 1,
};
export const author = sha256("fixture author"),
  reviewer = sha256("fixture reviewer");
export function memory() {
  const values = new Map<string, unknown>();
  const revoked = new Set<string>();
  const add = (value: unknown) => {
    const digest = evidenceDigest(value);
    values.set(digest, value);
    return digest;
  };
  return { values, add, revoked, read: (digest: string) => values.get(digest) };
}
export function lineage(name: string) {
  return {
    id: sha256("id/" + name),
    lineage: sha256("lineage/" + name),
    sourceFamily: sha256("source/" + name),
    seedFamily: sha256("seed/" + name),
    artistFamily: sha256("artist/" + name),
    derivativeFamily: sha256("derivative/" + name),
  };
}
export function cohort() {
  const holdout = Array.from({ length: 50 }, (_, i) => lineage(`holdout-${i}`));
  const manifest = {
    version: 1,
    level: "L1",
    revision: identity.head,
    model: identity.model,
    runtime: identity.runtime,
    rubric: sha256("rubric"),
    writer: author,
    reviewer,
    evidenceClass: "synthetic",
    cases: holdout.map(({ id, lineage }) => ({ id, lineage })),
  };
  const submission = {
    cohort: cohortDigest(manifest),
    revision: identity.head,
    reviewer,
    results: holdout.map(({ id }, i) => ({
      id,
      mandatoryChecks: true,
      oracle: null,
      outcome: i < 45 ? "accepted" : "abstained",
    })),
  };
  const normalized = {
    ...submission,
    controls: Object.fromEntries(CONTROLS.map((control) => [control, true])),
  };
  return { manifest, submission, normalized, holdout };
}
