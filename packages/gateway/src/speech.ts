import { GatewayError } from "./errors.ts";
import { untilAborted } from "./slots.ts";
import type { GatewayRequest } from "./types.ts";

type Scope = Pick<GatewayRequest, "project" | "purpose" | "classification"> & {
  readonly principalId: string;
};

export interface ReviewedSpeechGrantV1 extends Scope {
  readonly version: 1;
  readonly capability: "local_reviewed_transcript";
  readonly handle: string;
  readonly revision: string;
  readonly expiresAtMs: number;
}

export interface ReviewedSpeechPort {
  /** The trusted local broker owns consent, artist review and revocation. */
  inspect(handle: string): ReviewedSpeechGrantV1 | null;
  read(handle: string, revision: string, signal: AbortSignal): Promise<string>;
}

const denied = () => new GatewayError("policy_denied", "reviewed_speech_denied");

/** Negotiates reviewed text before constructing an ordinary text-only gateway request. */
export async function readReviewedSpeech(
  port: ReviewedSpeechPort | undefined,
  handle: string,
  scope: Scope,
  signal: AbortSignal,
  now = Date.now,
): Promise<{ readonly role: "user"; readonly content: string }> {
  if (!port || !/^[a-zA-Z0-9_-]{1,128}$/u.test(handle)) throw denied();
  const expected = { ...scope };
  const authorized = (): string => {
    const grant = port.inspect(handle) as Partial<
      Record<keyof ReviewedSpeechGrantV1, unknown>
    > | null;
    if (
      grant?.version !== 1 ||
      grant.capability !== "local_reviewed_transcript" ||
      grant.handle !== handle ||
      grant.project !== expected.project ||
      grant.principalId !== expected.principalId ||
      grant.purpose !== expected.purpose ||
      grant.classification !== expected.classification ||
      typeof grant.revision !== "string" ||
      grant.revision.length === 0 ||
      typeof grant.expiresAtMs !== "number" ||
      !Number.isSafeInteger(grant.expiresAtMs) ||
      !(now() < grant.expiresAtMs)
    )
      throw denied();
    return grant.revision;
  };
  try {
    signal.throwIfAborted();
    const revision = authorized();
    const content = await untilAborted(port.read(handle, revision, signal), signal);
    signal.throwIfAborted();
    if (
      authorized() !== revision ||
      typeof content !== "string" ||
      content.length === 0 ||
      content.length > 32_768
    )
      throw denied();
    return { role: "user", content };
  } catch {
    if (signal.aborted) throw new GatewayError("cancelled", "reviewed_speech_cancelled");
    throw denied();
  }
}
