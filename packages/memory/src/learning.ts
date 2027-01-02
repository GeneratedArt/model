import {
  canonicalize,
  isPlainObject,
  sha256,
  type Sha256,
  type SourceRef,
} from "@generatedart/contracts";
import type { Lesson, Memory, Submission, Use } from "./memory.ts";

export const LEARNING_MEDIA_TYPE = "application/vnd.generatedart.learning+json";
export const LEARNING_CATEGORIES = [
  "architecture-decision",
  "creative-technique",
  "recurring-bug",
  "verified-fix",
  "rejected-proposal",
  "artist-approved-revision",
  "evaluation-failure",
  "runtime-limitation",
  "recovery-procedure",
] as const;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PURPOSE = /^[a-z][a-z0-9-]{0,62}$/;

/** Canonical private artifact. The Claim pins its SourceRef and the independent review cites it. */
export interface LearningMetadata {
  readonly schema: "generatedart.learning/v1";
  readonly category: (typeof LEARNING_CATEGORIES)[number];
  readonly purpose: string;
  readonly modelRevision: Sha256 | null;
  readonly runtimeRevision: Sha256 | null;
}

function isRevision(value: unknown): value is Sha256 | null {
  return value === null || (typeof value === "string" && DIGEST.test(value));
}

export function learningBytes(input: LearningMetadata): Uint8Array {
  if (
    !isPlainObject(input) ||
    Object.keys(input).length !== 5 ||
    (input.schema as unknown) !== "generatedart.learning/v1" ||
    !LEARNING_CATEGORIES.includes(input.category) ||
    typeof input.purpose !== "string" ||
    !PURPOSE.test(input.purpose) ||
    !isRevision(input.modelRevision) ||
    !isRevision(input.runtimeRevision)
  )
    throw new Error("invalid learning metadata");
  return Buffer.from(canonicalize(input));
}

function metadataSource(sources: readonly SourceRef[]): SourceRef | null {
  const found = sources.filter(({ content }) => content.mediaType === LEARNING_MEDIA_TYPE);
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** Retain a proposal in the ordinary pending ledger so it requires independent admission. */
export function submitLearning(
  memory: Memory,
  submission: Submission,
  metadata: LearningMetadata,
  at: string,
) {
  if (!memory.authenticated) throw new Error("learning needs authenticated memory");
  const bytes = learningBytes(metadata);
  const source = metadataSource(submission.sources);
  const { claim, repair } = submission;
  if (
    source === null ||
    source.content.byteLength !== bytes.byteLength ||
    source.content.digest !== sha256(bytes) ||
    !claim.evidence.some(({ sourceDigest }) => sourceDigest === source.digest) ||
    claim.evidence.length < 2 ||
    claim.subject === null ||
    claim.createdAt > at ||
    claim.expiresAt === null ||
    claim.expiresAt <= at
  )
    throw new Error("learning needs a pinned subject, evidence and expiration");
  if (
    metadata.category === "verified-fix" &&
    (repair === null ||
      repair.repair.patchDigest === null ||
      repair.rerun.patchDigest !== repair.repair.patchDigest ||
      repair.rerun.subject.revision !== claim.subject.revision ||
      repair.rerun.subject.repositoryId !== claim.subject.repositoryId)
  )
    throw new Error("verified fix needs a rerun of the exact patch");
  return memory.submit(submission, at);
}

export interface VerifiedLesson extends Lesson {
  readonly metadata: LearningMetadata;
}

/** Resolves only artifacts named by currently authorized, independently admitted claims. */
export function searchLearning(
  memory: Memory,
  query: string,
  use: Use,
  read: (digest: Sha256) => Uint8Array | null,
): VerifiedLesson[] {
  if (!memory.authenticated) return [];
  return memory.search(query, use).flatMap((lesson) => {
    const source = metadataSource(memory.evidenceFor(lesson.claim.digest, use));
    if (source === null || source.content.byteLength > 4096) return [];
    try {
      const bytes = read(source.content.digest);
      if (
        bytes === null ||
        bytes.byteLength !== source.content.byteLength ||
        sha256(bytes) !== source.content.digest
      )
        return [];
      const metadata = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ) as LearningMetadata;
      if (
        !Buffer.from(learningBytes(metadata)).equals(bytes) ||
        metadata.purpose !== use.purpose ||
        !memory.evidenceFor(lesson.claim.digest, use).some(({ digest }) => digest === source.digest)
      )
        return [];
      return [{ ...lesson, metadata }];
    } catch {
      return [];
    }
  });
}
