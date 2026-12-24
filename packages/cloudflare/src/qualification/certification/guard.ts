import { HttpFailure, type HttpPort } from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import type { StopRule } from "./plan.ts";
import type { Scope } from "./scope.ts";

const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const SCOPED = new Set(["{account_id}", "{zone_id}"]);
/**
 * A path of the manifest as an expression. Each placeholder is one segment, and the accounts and
 * zones have to be the approved ones.
 */
const patternOf = (path: string, scopeIds: readonly string[]): RegExp => {
  const ours = scopeIds.length === 0 ? "(?!)" : `(?:${scopeIds.map(escape).join("|")})`;
  const parts = path
    .split(/(\{[^}]+\})/u)
    .map((part) => (SCOPED.has(part) ? ours : part.startsWith("{") ? "[^/]+" : escape(part)));
  return new RegExp(`^/client/v4${parts.join("")}$`, "u");
};

/**
 * The last thing before the network. It counts what is really sent, whatever the connector says,
 * and lets through only the operations of the scope and the check of the token itself.
 */
export class Guard {
  sent = 0;
  synthetic: boolean | null = null;
  readonly #allowed: readonly { method: string; path: RegExp }[];
  readonly #cap: number;
  readonly #mayGoOn: () => StopRule | null;
  readonly #stop: (rule: StopRule) => void;

  constructor(
    scope: Scope,
    scopeIds: readonly string[],
    mayGoOn: () => StopRule | null,
    stop: (rule: StopRule) => void,
  ) {
    this.#cap = scope.requestCap;
    this.#mayGoOn = mayGoOn;
    this.#stop = stop;
    const ids = scope.operations.map(({ id }) => id);
    this.#allowed = ["tokens.account.verify", "tokens.user.verify", ...ids].flatMap((id) => {
      const { method, path } = MANIFEST.get(id).descriptor;
      return method === null || path === null ? [] : [{ method, path: patternOf(path, scopeIds) }];
    });
  }

  /** The host has to build its transport on what this returns. */
  readonly wrap = (http: HttpPort): HttpPort => {
    // One real port is enough to make the whole run real.
    this.synthetic = (this.synthetic ?? true) && http.synthetic;
    return {
      synthetic: http.synthetic,
      send: async (request, signal) => {
        const refused = this.#check(request.method, request.url);
        if (refused !== null) {
          this.#stop(refused);
          throw new HttpFailure(false);
        }
        this.sent++;
        return http.send(request, signal);
      },
    };
  };

  #check(method: string, url: string): StopRule | null {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return "unexpected_request";
    }
    const known =
      target.origin === "https://api.cloudflare.com" &&
      this.#allowed.some((one) => one.method === method && one.path.test(target.pathname));
    if (!known) return "unexpected_request";
    if (this.sent >= this.#cap) return "request_cap";
    return this.#mayGoOn();
  }
}
