import { sha256, structuredDigest, isPlainObject } from "../../../packages/contracts/src/index.ts";
import type { EphemeralAudio } from "./pcm.ts";
import type { SpeechResult, VoicePorts } from "./voice.ts";

export interface SpeechWorkerGrant {
  readonly purpose: "artist_brief";
  readonly decoderDigest: string;
  readonly checkpointDigest: string;
  readonly modelVersion: string;
  readonly runtimeVersion: string;
  readonly expiresAtMs: number;
  readonly memoryBytes: number;
  readonly wallMs: number;
}

export interface SupervisedSpeechHost {
  readonly current: () => SpeechWorkerGrant | null;
  readonly run: (
    frame: { readonly header: Uint8Array; readonly pcm: Uint8Array },
    grant: SpeechWorkerGrant,
    signal: AbortSignal,
  ) => Promise<{
    readonly stopped: boolean;
    readonly observedLocal: boolean;
    readonly payload: unknown;
  }>;
}

const hash = (value: string) => /^sha256:[a-f0-9]{64}$/u.test(value);
const validGrant = (value: SpeechWorkerGrant, now: number) =>
  (value.purpose as unknown) === "artist_brief" &&
  hash(value.decoderDigest) &&
  hash(value.checkpointDigest) &&
  Number.isSafeInteger(value.expiresAtMs) &&
  value.expiresAtMs > now &&
  Number.isSafeInteger(value.wallMs) &&
  value.wallMs >= 1000 &&
  value.wallMs <= 120_000 &&
  Number.isSafeInteger(value.memoryBytes) &&
  value.memoryBytes >= 512 * 2 ** 20 &&
  value.memoryBytes <= 16 * 2 ** 30;

/** Connect one ephemeral lease to a host that verifies the isolated worker and confirms teardown. */
export function bindSpeechWorker(
  audio: EphemeralAudio,
  host: SupervisedSpeechHost,
  now: () => number,
  language: string | null = null,
): Pick<VoicePorts, "transcribe" | "verifyLocal"> {
  if (language !== null && !/^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/u.test(language))
    throw new Error("unsupported_language_hint");

  const receipts = new WeakMap<SpeechResult, { handle: string; grant: string }>();
  const current = () => {
    const grant = host.current();
    const time = now();
    if (!grant || !Number.isSafeInteger(time) || !validGrant(grant, time)) return null;
    return structuredClone(grant);
  };
  const identity = (grant: SpeechWorkerGrant) =>
    structuredDigest("speech-worker/v1/approval", grant);

  return {
    transcribe: (handle, signal) =>
      audio.use(handle, signal, async (ownedPcm, durationMs) => {
        const pcm = ownedPcm.subarray(0, durationMs * 32);
        const grant = current();
        if (!grant) throw new Error("speech_worker_unapproved");
        const grantDigest = identity(grant);
        const pcmDigest = sha256(pcm);
        const header = new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            clipHandle: handle,
            language,
            pcmBytes: pcm.byteLength,
            pcmDigest,
          }) + "\n",
        );
        const remaining = Math.min(grant.wallMs, grant.expiresAtMs - now());
        if (remaining <= 0) throw new Error("speech_worker_unapproved");
        const active = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
        const reply = await host.run({ header, pcm }, structuredClone(grant), active);
        active.throwIfAborted();
        const latest = current();
        const body = reply.payload;
        if (
          (reply.stopped as unknown) !== true ||
          (reply.observedLocal as unknown) !== true ||
          !latest ||
          identity(latest) !== grantDigest
        )
          throw new Error("speech_worker_unverified");
        if (
          !isPlainObject(body) ||
          body["schemaVersion"] !== 1 ||
          body["clipHandle"] !== handle ||
          body["pcmDigest"] !== pcmDigest ||
          body["checkpointDigest"] !== grant.checkpointDigest ||
          body["decoderDigest"] !== grant.decoderDigest ||
          !isPlainObject(body["result"]) ||
          typeof body["elapsedMs"] !== "number" ||
          !Number.isSafeInteger(body["elapsedMs"]) ||
          body["elapsedMs"] < 0 ||
          body["elapsedMs"] > remaining ||
          typeof body["peakMemoryBytes"] !== "number" ||
          !Number.isSafeInteger(body["peakMemoryBytes"]) ||
          body["peakMemoryBytes"] <= 0 ||
          body["peakMemoryBytes"] > grant.memoryBytes ||
          body["result"]["schemaVersion"] !== 1 ||
          body["result"]["evidenceClass"] !== "observed" ||
          body["result"]["modelVersion"] !== grant.modelVersion ||
          body["result"]["runtimeVersion"] !== grant.runtimeVersion
        )
          throw new Error("speech_worker_identity_differs");
        // VoiceInput checks the full segment and gap shape before exposing the draft.
        const result = structuredClone(body["result"]) as unknown as SpeechResult;
        receipts.set(result, { handle, grant: grantDigest });
        return result;
      }),
    verifyLocal(handle, result) {
      const sealed = receipts.get(result);
      const grant = current();
      return grant !== null && sealed?.handle === handle && sealed.grant === identity(grant);
    },
  };
}
