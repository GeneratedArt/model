import {
  HttpFailure,
  type HttpPort,
  type HttpResponse,
  type OperationDescriptor,
} from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import type { StopRule } from "./plan.ts";
import type { Scope, TrialStep } from "./scope.ts";

const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const SCOPED = new Set(["{account_id}", "{zone_id}"]);
/** An encoded slash, backslash, dot or percent sign could mean another path to the provider. */
const HIDDEN = /%(?:2f|5c|2e|25)/iu;
/**
 * A path of the manifest as an expression. Each placeholder is one segment, and the accounts and
 * zones have to be the approved ones. The groups are the resources that the path names.
 */
const patternOf = (path: string, scopeIds: readonly string[]): RegExp => {
  const ours = scopeIds.length === 0 ? "(?!)" : `(?:${scopeIds.map(escape).join("|")})`;
  const parts = path
    .split(/(\{[^}]+\})/u)
    .map((part) => (SCOPED.has(part) ? ours : part.startsWith("{") ? "([^/]+)" : escape(part)));
  return new RegExp(`^/client/v4${parts.join("")}$`, "u");
};

interface Allowed {
  readonly id: string;
  readonly risk: OperationDescriptor["risk"];
  readonly method: string;
  readonly path: RegExp;
}
interface Match extends Allowed {
  readonly resources: readonly string[];
}
/** Something that this trial made, by every name the provider gave it. */
interface Made {
  readonly names: ReadonlySet<string>;
  /** It is no part of something else, so it has to be removed by itself. */
  readonly standsAlone: boolean;
}

const LONGEST_ANSWER = 256 * 1024;
const NAMES = ["id", "uuid", "queue_id", "name"];
const namesIn = (answer: string): string[] => {
  try {
    const { result } = JSON.parse(answer) as { result?: Record<string, unknown> | null };
    return NAMES.map((key) => result?.[key]).filter((one) => typeof one === "string");
  } catch {
    return [];
  }
};

/**
 * The last thing before the network. It counts what is really sent, whatever the connector says,
 * and lets through only the check of the token and what the scope allows at this moment. In a
 * trial that is the operations of the present step, on what the trial itself has made.
 */
export class Guard {
  sent = 0;
  /** Whether what was sent went to a synthetic provider. Null before the first request. */
  synthetic: boolean | null = null;
  readonly #tokenChecks: readonly Allowed[];
  readonly #allowed: readonly Allowed[];
  readonly #scope: Scope;
  readonly #mayGoOn: () => Promise<StopRule | null>;
  readonly #stop: (rule: StopRule) => void;
  #step: TrialStep | null = null;
  #made: Made[] = [];
  #isClosed = false;

  constructor(
    scope: Scope,
    scopeIds: readonly string[],
    mayGoOn: () => Promise<StopRule | null>,
    stop: (rule: StopRule) => void,
  ) {
    this.#scope = scope;
    this.#mayGoOn = mayGoOn;
    this.#stop = stop;
    const resolve = (ids: readonly string[]): Allowed[] =>
      ids.flatMap((id) => {
        const { method, path, risk } = MANIFEST.get(id).descriptor;
        return method === null || path === null
          ? []
          : [{ id, risk, method, path: patternOf(path, scopeIds) }];
      });
    this.#tokenChecks = resolve(["tokens.account.verify", "tokens.user.verify"]);
    this.#allowed = resolve(scope.operations.map(({ id }) => id));
  }

  /** Says which step begins. A new trial starts with nothing of its own. */
  enter(step: TrialStep): void {
    if (step === "create") this.#made = [];
    this.#step = step;
  }
  leave(): void {
    this.#step = null;
  }

  /** Whether something that this trial made has not been removed again, as far as was seen. */
  get hasLeftovers(): boolean {
    return this.#made.some(({ standsAlone }) => standsAlone);
  }

  /** Nothing passes after the run, however long the host keeps the port. */
  close(): void {
    this.#isClosed = true;
  }

  /** The host has to build its transport on what this returns. */
  readonly wrap = (http: HttpPort): HttpPort => ({
    synthetic: http.synthetic,
    send: async (request, signal) => {
      const found = this.#find(request.method, request.url);
      const refused =
        found === null
          ? "unexpected_request"
          : // The answers of two providers in one report would prove nothing.
            (this.synthetic ?? http.synthetic) !== http.synthetic
            ? "mixed_networks"
            : await this.#mayGoOn();
      // Others may have been sent, and the step or the run may have ended, while this one waited.
      const rule =
        refused ??
        (this.#find(request.method, request.url) === null ? "unexpected_request" : null) ??
        (this.sent >= this.#scope.requestCap ? "request_cap" : null);
      if (rule !== null || found === null) {
        this.#stop(rule ?? "unexpected_request");
        throw new HttpFailure(false);
      }
      this.sent++;
      this.synthetic = http.synthetic;
      const response = await http.send(request, signal);
      return this.#scope.trials === null || found.risk === "READ"
        ? response
        : this.#watch(found, response);
    },
  });

  #find(method: string, url: string): Match | null {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return null;
    }
    if (this.#isClosed || target.origin !== "https://api.cloudflare.com") return null;
    if (HIDDEN.test(target.pathname)) return null;
    const { trials } = this.#scope;
    const step = this.#step;
    const now =
      trials === null
        ? this.#allowed
        : this.#allowed.filter(({ id }) => step !== null && trials.steps[step].includes(id));
    for (const one of [...this.#tokenChecks, ...now]) {
      const match = one.method === method ? one.path.exec(target.pathname) : null;
      if (match === null) continue;
      const found = { ...one, resources: match.slice(1) };
      return found.risk === "READ" || this.#isOurs(found) ? found : null;
    }
    return null;
  }

  /** A change may touch what this trial made. What the owner lent may be changed, not destroyed. */
  #isOurs({ risk, resources }: Match): boolean {
    const lent = risk === "DESTRUCTIVE" ? [] : (this.#scope.trials?.disposable ?? []);
    return resources.every(
      (name) => lent.includes(name) || this.#made.some(({ names }) => names.has(name)),
    );
  }

  /** Learns from the provider's own answer what was made or removed. */
  #watch(found: Match, response: HttpResponse): HttpResponse {
    if (response.status < 200 || response.status > 299) return response;
    if (found.method === "DELETE")
      this.#made = this.#made.filter(({ names }) => !names.has(found.resources.at(-1) ?? ""));
    if (found.method !== "POST") return response;
    const { body } = response;
    const learn = (answer: string): void => {
      const lent = this.#scope.trials?.disposable ?? [];
      const names = namesIn(answer).filter(
        (name) => !lent.includes(name) && !found.resources.includes(name),
      );
      if (names.length > 0)
        this.#made.push({ names: new Set(names), standsAlone: found.resources.length === 0 });
    };
    return {
      ...response,
      body: (async function* () {
        const parts: Uint8Array[] = [];
        let size = 0;
        for await (const part of body) {
          size += part.length;
          if (size <= LONGEST_ANSWER) parts.push(part);
          yield part;
        }
        // An answer that was too long is cut off, and so teaches nothing.
        learn(Buffer.concat(parts).toString("utf8"));
      })(),
    };
  }
}
