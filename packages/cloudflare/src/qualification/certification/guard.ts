import {
  HttpFailure,
  type HttpPort,
  type HttpResponse,
  type OperationDescriptor,
} from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import type { StopRule } from "./plan.ts";
import type { Scope, TrialStep } from "./scope.ts";
import { borrowedQueueFields } from "./restoration.ts";

const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const SCOPED = new Set(["{account_id}", "{zone_id}"]);
/** An encoded slash, backslash, dot or percent sign could mean another path to the provider. */
const HIDDEN = /%(?:2f|5c|2e|25)/iu;
/**
 * A path of the manifest as an expression. Each placeholder is one segment, and the accounts and
 * zones have to be the approved ones. The groups are the resources that the path names.
 */
const patternOf = (path: string, accounts: readonly string[], zones: readonly string[]): RegExp => {
  const choices = (ids: readonly string[]) =>
    ids.length === 0 ? "(?!)" : `(?:${ids.map(escape).join("|")})`;
  const parts = path.split(/(\{[^}]+\})/u).map((part) => {
    if (part === "{account_id}") return choices(accounts);
    if (part === "{zone_id}") return choices(zones);
    return part.startsWith("{") ? "([^/]+)" : escape(part);
  });
  return new RegExp(`^/client/v4${parts.join("")}$`, "u");
};

interface Allowed {
  readonly id: string;
  readonly risk: OperationDescriptor["risk"];
  readonly method: string;
  readonly path: RegExp;
  readonly template: string;
}
interface Match extends Allowed {
  /** The decoded path up to each resource that it names, so that a queue is never a Worker. */
  readonly resources: readonly string[];
  readonly pathname: string;
}
/** Something that this trial made. */
interface Made {
  /** Its own path. Null while nobody has read what the provider called it. */
  address: string | null;
  /** It does not go when something else of this trial goes, so it has to be removed by itself. */
  readonly standsAlone: boolean;
  readonly operationId: string;
}

/** What the last part of a path below each collection is called, such as `queue_id`. */
const ITEM_OF = new Map(
  MANIFEST.list().flatMap(({ descriptor: { path } }) => {
    const found = /^(.+)\/\{([^}]+)\}$/u.exec(path ?? "");
    return found === null ? [] : [[found[1] ?? "", found[2] ?? ""] as const];
  }),
);

/** `HIDDEN` was refused before, so nothing here can turn into another path. */
const decoded = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/**
 * What the provider itself keeps for good. Everything else that is added to something lent has to
 * be removed, also if this connector has no operation for it. Then such a trial cannot be clean.
 */
const LASTING = new Set(["workers.versions.create", "workers.deployments.create", "d1.restore"]);

/** An empty answer to a deletion says yes. Any other has to say so in words. */
const isDone = (answer: string): boolean => {
  if (answer.trim() === "") return true;
  try {
    return (JSON.parse(answer) as { success?: unknown } | null)?.success === true;
  } catch {
    return false;
  }
};

const LONGEST_ANSWER = 256 * 1024;
/** The one field that the paths below this collection use. Another name proves nothing. */
const nameIn = (answer: string, collection: string): string | null => {
  const item = ITEM_OF.get(collection);
  if (item === undefined) return null;
  const fields = item.endsWith("_name") ? [item, "name"] : [item, "uuid", "id"];
  try {
    const { result } = JSON.parse(answer) as { result?: Record<string, unknown> | null };
    const found = fields.map((key) => result?.[key]).find((one) => one !== undefined);
    return typeof found === "string" && found !== "" && !found.includes("/") ? found : null;
  } catch {
    return null;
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
  /** Parts of something lent that nobody can remove. They outlast the run. */
  #lasting: Made[] = [];
  #isClosed = false;
  #verified = new Set<string>();
  #touched = new Map<string, Set<string>>();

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
          : [
              {
                id,
                risk,
                method,
                path: patternOf(
                  path,
                  scopeIds.slice(0, scope.accounts.length),
                  scopeIds.slice(scope.accounts.length),
                ),
                template: path,
              },
            ];
      });
    this.#tokenChecks = resolve(["tokens.account.verify", "tokens.user.verify"]);
    this.#allowed = resolve(scope.operations.map(({ id }) => id));
  }

  /** Accept only baselines independently verified for this trial. */
  beginRestoration(addresses: readonly string[]): void {
    this.#verified = new Set(addresses);
    this.#touched.clear();
  }

  get touched(): readonly { readonly address: string; readonly fields: readonly string[] }[] {
    return [...this.#touched].map(([address, fields]) => ({ address, fields: [...fields].sort() }));
  }

  /** Says which step begins. A new trial starts with nothing of its own. */
  enter(step: TrialStep): void {
    if (step === "create") this.#made = [];
    this.#step = step;
  }
  leave(): void {
    this.#step = null;
  }

  /**
   * Whether something that this trial made has not been removed again. What was perhaps made, by
   * a request without a clear answer, counts too: nobody could remove it by its name.
   */
  get hasLeftovers(): boolean {
    return this.#made.some(({ standsAlone }) => standsAlone);
  }

  /** How often each operation added something to a lent resource that stays there for good. */
  get lasting(): Readonly<Record<string, number>> {
    const found: Record<string, number> = {};
    for (const { operationId } of this.#lasting) found[operationId] = (found[operationId] ?? 0) + 1;
    return found;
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
      const step = this.#step;
      const refused =
        found === null ? "unexpected_request" : ((await this.#mayGoOn()) ?? this.#mixes(http));
      // Others may have been sent, and the step or the run may have ended, while this one waited.
      const rule =
        refused ??
        (this.#step !== step || this.#find(request.method, request.url) === null
          ? "unexpected_request"
          : null) ??
        (this.sent >= this.#scope.requestCap ? "request_cap" : null);
      if (rule !== null || found === null) {
        this.#stop(rule ?? "unexpected_request");
        throw new HttpFailure(false);
      }
      const address = found.resources.at(-1);
      const isBorrowedChange =
        address !== undefined &&
        this.#isLent(address) &&
        (found.method === "PATCH" || found.method === "PUT");
      if (isBorrowedChange) {
        const fields = found.id === "queues.update" ? borrowedQueueFields(request.body) : null;
        const target = new URL(request.url);
        if (
          !http.synthetic ||
          !this.#verified.has(address) ||
          fields === null ||
          target.search !== "" ||
          target.hash !== ""
        ) {
          this.#stop("unexpected_request");
          throw new HttpFailure(false);
        }
        // Record before dispatch. A dropped response cannot prove the setting stayed the same.
        this.#touched.set(address, new Set([...(this.#touched.get(address) ?? []), ...fields]));
      }
      this.sent++;
      this.synthetic = http.synthetic;
      if (this.#scope.trials === null || found.risk === "READ") return http.send(request, signal);
      // Until the provider has clearly refused it, the thing may exist.
      const made = found.method === "POST" ? this.#expect(found) : null;
      try {
        const response = await http.send(request, signal);
        return this.#watch(found, response, made);
      } catch (error) {
        if (error instanceof HttpFailure && !error.sent) this.#forget(made);
        throw error;
      }
    },
  });

  /** The answers of two providers in one report would prove nothing. */
  #mixes(http: HttpPort): StopRule | null {
    return (this.synthetic ?? http.synthetic) === http.synthetic ? null : "mixed_networks";
  }

  #expect({ id, resources }: Match): Made {
    const whole = resources.at(-1);
    const isPart = this.#made.some(({ address }) => address !== null && address === whole);
    const isLasting = whole !== undefined && !isPart && LASTING.has(id);
    const made: Made = {
      ...{ address: null, operationId: id },
      standsAlone: !isPart && !isLasting,
    };
    this.#made.push(made);
    if (isLasting) this.#lasting.push(made);
    return made;
  }

  #forget(gone: Made | null): void {
    this.#made = this.#made.filter((one) => one !== gone);
    this.#lasting = this.#lasting.filter((one) => one !== gone);
  }

  #find(method: string, url: string): Match | null {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return null;
    }
    if (
      this.#isClosed ||
      target.origin !== "https://api.cloudflare.com" ||
      target.username !== "" ||
      target.password !== ""
    )
      return null;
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
      const { pathname } = target;
      const names = match.slice(1);
      const resources = names.map((_, n) => {
        // The template tells which parts of the path are names, whatever they look like.
        const parts = one.template.split("/");
        const places = parts.flatMap((part, i) =>
          /^\{/u.test(part) && !SCOPED.has(part) ? [i] : [],
        );
        // The two parts in front are /client/v4.
        return decoded(
          pathname
            .split("/")
            .slice(0, (places[n] ?? 0) + 3)
            .join("/"),
        );
      });
      const found = { ...one, pathname, resources };
      return found.risk === "READ" || this.#isOurs(found) ? found : null;
    }
    return null;
  }

  #isLent(address: string): boolean {
    const place = address.replace(/^\/client\/v4\/(?:accounts|zones)\/[^/]+\//u, "");
    return this.#scope.trials?.disposable.includes(place) === true;
  }

  /**
   * A change may touch what this trial made. What the owner lent may be changed, not destroyed.
   * A change that names nothing in its path could be about anything, unless it makes something.
   */
  #isOurs({ method, risk, resources }: Match): boolean {
    if (resources.length === 0) return method === "POST";
    return resources.every(
      (address) =>
        (this.#isLent(address) && method !== "DELETE" && risk !== "DESTRUCTIVE") ||
        this.#made.some((one) => one.address === address),
    );
  }

  /** Learns from the provider's own answer what was made or removed. */
  #watch(found: Match, response: HttpResponse, made: Made | null): HttpResponse {
    const { status, body } = response;
    // After a 408 the provider may still have done it.
    if (status >= 400 && status < 500 && status !== 408) this.#forget(made);
    if (status < 200 || status > 299) return response;
    if (made === null && found.method !== "DELETE") return response;
    const learn = (answer: string): void => {
      if (made === null) {
        if (!isDone(answer)) return;
        const gone = found.resources.at(-1);
        this.#made = this.#made.filter(({ address }) => address === null || address !== gone);
        return;
      }
      const name = nameIn(answer, found.template);
      if (name === null) return;
      const address = `${decoded(found.pathname)}/${name}`;
      if (!this.#isLent(address)) made.address = address;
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
        if (size <= LONGEST_ANSWER) learn(Buffer.concat(parts).toString("utf8"));
      })(),
    };
  }
}
