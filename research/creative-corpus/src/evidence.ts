import { sealRecord, sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  manifestDigest,
  parseManifest,
  recipeDigest,
} from "../../../packages/artwork-manifest/src/index.ts";
export { cohortDigest as frozenCohortIdentity } from "../../../evaluation/protocol/src/index.ts";

interface ProgramEvidence {
  readonly id: string;
  readonly revision: string;
  readonly lineage: string;
  readonly language: "python3" | "javascript" | "wgsl";
  readonly program: string;
  readonly at: string;
}

const id = (value: string) => /^[a-z0-9][a-z0-9._:-]{0,80}$/u.test(value);

/** Emit the shared provenance, recipe and evaluation identities without making a qualification claim. */
export function bindProgramEvidence(program: ProgramEvidence, artwork: string | null = null) {
  if (
    ![program.id, program.revision, program.lineage].every(id) ||
    !["python3", "javascript", "wgsl"].includes(program.language) ||
    Buffer.byteLength(program.program) === 0 ||
    Buffer.byteLength(program.program) > 32_000
  )
    throw new Error("invalid_corpus_program");

  const content = {
    digest: sha256(program.program),
    byteLength: Buffer.byteLength(program.program),
    mediaType: { python3: "text/x-python", javascript: "text/javascript", wgsl: "text/wgsl" }[
      program.language
    ],
  };
  const manifest = artwork === null ? null : parseManifest(artwork);
  if (
    manifest !== null &&
    (manifest.status !== "draft" ||
      manifest.provenance.evidenceClass !== "synthetic" ||
      !manifest.bundle.files.some(
        (file) =>
          file.role === "code" &&
          file.digest === content.digest &&
          file.byteLength === content.byteLength &&
          file.mediaType === content.mediaType,
      ))
  )
    throw new Error("corpus_manifest_mismatch");

  const source = sealRecord<"SourceRef">({
    schema: "SourceRef",
    schemaVersion: 1,
    id: `src_${program.id}`,
    project: "model",
    classification: "public",
    policyVersion: "creative-corpus-1",
    createdAt: program.at,
    provenance: {
      producer: "synthetic-corpus",
      method: "deterministic",
      evidenceClass: "synthetic",
      derivedFrom: [],
    },
    origin: {
      kind: "document",
      provider: "synthetic",
      documentId: program.id,
      revision: program.revision,
      locator: { tab: null, range: null, startOffset: null, endOffset: null },
    },
    content,
  });

  return {
    source,
    artwork:
      manifest === null
        ? null
        : { manifest: manifestDigest(manifest), recipe: recipeDigest(manifest) },
    evaluationCase: {
      id: structuredDigest("creative-corpus-case/1", [
        program.id,
        program.revision,
        content.digest,
      ]),
      lineage: structuredDigest("creative-corpus-lineage/1", program.lineage),
    },
  };
}
