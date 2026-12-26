import {
  HttpFailure,
  type Context,
  type HttpPort,
  type HttpRequest,
  type HttpResponse,
  type ResourceRef,
} from "@generatedart/cloudflare";
import {
  FixtureAudit,
  FixtureAuthorizer,
  FixtureBroker,
  FixtureDirectory,
  fixtureContext,
  fixtureRef,
  VirtualClock,
} from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST, type OperationManifest } from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport, type TransportLimits } from "@generatedart/cloudflare/core/transport";

export type Answer =
  | { status?: number; headers?: Record<string, string>; body?: unknown; chunks?: Uint8Array[] }
  | "unsent"
  | "lost"
  | "hang"
  | "hang-in-body";

/** Answers in order and remembers every request. An unexpected request throws. */
export class ScriptedHttp implements HttpPort {
  synthetic = true;
  readonly requests: HttpRequest[] = [];
  readonly answers: Answer[] = [];
  running = 0;
  mostAtOnce = 0;
  aborted = 0;
  onSend: ((request: HttpRequest) => Answer | Promise<Answer>) | null = null;

  async send(request: HttpRequest, signal: AbortSignal): Promise<HttpResponse> {
    this.requests.push(request);
    this.running += 1;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.running);
    try {
      const answer = this.onSend === null ? this.answers.shift() : await this.onSend(request);
      if (answer === undefined) throw new Error("unexpected request");
      if (answer === "unsent" || answer === "lost") throw new HttpFailure(answer === "lost");
      if (answer === "hang") return await this.#never(signal);
      const {
        status = 200,
        headers = {},
        body,
        chunks,
      } = answer === "hang-in-body" ? { body: "" } : answer;
      const text = typeof body === "string" ? body : JSON.stringify(body ?? {});
      const never = () => this.#never(signal);
      return {
        ...{ status, headers },
        body: (async function* () {
          yield* chunks ?? [Buffer.from(text)];
          if (answer === "hang-in-body") await never();
        })(),
      };
    } finally {
      this.running -= 1;
    }
  }

  #never(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        this.aborted += 1;
        reject(new HttpFailure(true));
      });
    });
  }
}

export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const SIBLING_ID = "sibling-canary";

export const accountRef = fixtureRef({ kind: "account", alias: "main" });
export const zoneRef = fixtureRef({ kind: "zone", alias: "main" });
export const queueRef = fixtureRef({ kind: "queue", alias: "render" });
export const bucketRef = fixtureRef({ kind: "r2_bucket", alias: "captures" });

export const ok = (result: unknown, info?: unknown): Answer => ({
  headers: { "cf-ray": "ray-1" },
  body: { success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) },
});

export const refused = (status: number, headers: Record<string, string> = {}): Answer => ({
  status,
  headers,
  body: { success: false, errors: [{ code: 10_000, message: "canary-message" }], result: null },
});

export function setup(
  limits: Partial<TransportLimits> = {},
  manifest: OperationManifest = MANIFEST,
  random: () => number = () => 1,
) {
  const http = new ScriptedHttp();
  const clock = new VirtualClock();
  const audit = new FixtureAudit();
  const broker = new FixtureBroker();
  const authorizer = new FixtureAuthorizer();
  authorizer.rule = () => true;
  const directory = new FixtureDirectory()
    .add("atlas", accountRef, "account_id", ACCOUNT_ID)
    .add("atlas", zoneRef, "zone_id", "zone-1")
    .add("atlas", queueRef, "queue_id", "queue-1")
    .add("atlas", bucketRef, "bucket_name", "captures-dev")
    .add("atlas", fixtureRef(), "script_name", "api-dev")
    .add("borealis", accountRef, "account_id", SIBLING_ID);
  const client = new CloudflareTransport({
    ...{ manifest, http, directory, authorizer, broker, audit, clock, limits },
    random,
  });
  const read = (
    operationId: string,
    target: ResourceRef,
    rest: { params?: Record<string, unknown>; limit?: number; cursor?: string } = {},
    context: Context = fixtureContext(),
    signal?: AbortSignal,
  ) => clock.drive(client.read(context, { operationId, target, ...rest }, signal));
  return { http, clock, audit, broker, authorizer, directory, client, read, manifest };
}
