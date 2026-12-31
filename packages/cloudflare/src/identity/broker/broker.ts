import { createHash, randomBytes } from "node:crypto";
import {
  type Clock,
  ConnectorError,
  type Context,
  type CredentialBroker,
  type CredentialLease,
  type HttpPort,
  type HttpRequest,
  isMutation,
  type MutationCall,
  type OperationDescriptor,
  requestDigest,
  requireContext,
  type Risk,
} from "../../core/contracts/index.ts";
import type { OperationManifest } from "../../core/operations/index.ts";
import { requireSignable } from "../../core/transport/index.ts";
import { fits, type GrantRegistry, placeholders } from "../grants/registry.ts";
import { isFolder } from "../grants/schema.ts";
import {
  alias,
  environment,
  instant,
  list,
  object,
  oneOf,
  type Parsed,
  projectKey,
  ShapeError,
  text,
} from "../grants/shape.ts";
import type { IdentityStore, Row } from "../grants/store.ts";
import type { Policy } from "../policy/policy.ts";
import { confinedTo, graphqlIds, readProblem } from "./read.ts";
import { type Json, redact } from "./redact.ts";

/** Where tokens live. The broker reads one for a single signature and keeps no copy. */
export interface Vault {
  read(
    credentialAlias: string,
    generation: number,
    options: { readonly signal: AbortSignal },
  ): Promise<string>;
}

/** The only place a token is ever sent to. */
export const API_ROOT = "https://api.cloudflare.com/client/v4";

const permissionName = text(/^[A-Za-z0-9][A-Za-z0-9 :()/&,._-]{0,99}$/);
const credentialRecord = object({
  alias,
  projectKey,
  environment,
  accountAlias: alias,
  /** Reads, development changes and high-impact changes use different tokens. */
  use: oneOf(["read", "dev-write", "high"]),
  tokenType: oneOf(["account", "user"]),
  /** What the operator approved for this token. */
  permissions: list(permissionName, 200),
});
export type CredentialRecord = Parsed<typeof credentialRecord>;

const USE: Readonly<Record<Risk, CredentialRecord["use"]>> = {
  READ: "read",
  PLAN: "read",
  DEV_WRITE: "dev-write",
  HIGH: "high",
  DESTRUCTIVE: "high",
};

const TOKEN = /^[A-Za-z0-9_-]{20,400}$/;
/** A token is checked again after this time, because the provider can end it without telling us. */
const VERIFIED_FOR_MS = 15 * 60 * 1000;
const VAULT_MS = 10_000;
const MAX_VERIFY_BYTES = 64 * 1024;
/** Nothing else is signed. A header can carry a credential or change who is asked. */
const HEADERS = ["accept", "content-type", "if-match", "if-none-match", "user-agent"];

export interface VerifyResult {
  readonly state: "verified" | "refused" | "unknown";
  readonly reasons: readonly string[];
}

export interface PermissionAudit {
  readonly state: "matches" | "differs" | "unknown" | "denied";
  readonly reported: readonly string[];
  readonly missing: readonly string[];
  readonly excess: readonly string[];
  readonly observedAt: string | null;
}

/** A lease that can also check an answer before anyone else sees it. */
export interface CheckedLease extends CredentialLease {
  /** Replaces provider IDs and text that looks secret. Throws if the token itself is in there. */
  scrub(value: Json): Promise<Json>;
}

export interface BrokerParts {
  readonly store: IdentityStore;
  readonly grants: GrantRegistry;
  readonly policy: Policy;
  readonly manifest: OperationManifest;
  readonly vault: Vault;
  readonly http: HttpPort;
  readonly clock: Clock;
}

interface Chosen {
  readonly record: CredentialRecord;
  readonly generation: number;
  readonly fingerprint: unknown;
}

const isSame = (one: Chosen, other: Chosen | string): boolean =>
  typeof other !== "string" &&
  one.record.alias === other.record.alias &&
  one.generation === other.generation;
const unavailable = (rule: string) => new ConnectorError("credential_unavailable", rule);
const denied = (rule: string) => new ConnectorError("policy_denied", rule);

/**
 * The only part that ever holds a token, and only while it signs. What it signs is one request
 * whose address, target, content and approval it checked itself, so a caller that skipped every
 * other check still gets nothing it can send. The header it returns holds the token, so what
 * receives it, the transport, has to be trusted.
 */
export class Broker implements CredentialBroker {
  readonly #p: BrokerParts;
  readonly #salt: string;
  readonly #leases = new Map<AbortController, { same: () => boolean; until: number }>();

  constructor(parts: BrokerParts) {
    this.#p = parts;
    const { store, grants } = parts;
    store.run("INSERT OR IGNORE INTO settings VALUES ('salt', ?)", randomBytes(32).toString("hex"));
    this.#salt = String(store.get("SELECT value FROM settings WHERE name = 'salt'")?.["value"]);
    grants.onChange(() => {
      this.#endLeases();
    });
  }

  // For operators

  /** Records that a token exists in the vault. It cannot be used until it is verified. */
  register(input: unknown): void {
    const record = credentialRecord(input);
    this.#p.store.run(
      "INSERT INTO credentials VALUES (?, ?, NULL, NULL)",
      ...[record.alias, JSON.stringify(record)],
    );
  }

  /** Announces a new generation, which an operator already put in the vault. */
  stage(credentialAlias: string, generation: number): void {
    const { store } = this.#p;
    store.transaction(() => {
      const row = store.get(
        "SELECT max(generation) AS last FROM generations WHERE alias = ?",
        credentialAlias,
      );
      if (!Number.isSafeInteger(generation) || generation <= Number(row?.["last"] ?? 0)) {
        throw unavailable("generation is not newer than the last one");
      }
      store.run(
        "INSERT INTO generations (alias, generation, state) VALUES (?, ?, 'staged')",
        ...[credentialAlias, generation],
      );
    });
  }

  /**
   * Asks the provider whether a token is active. Only an operator can start this. An ordinary
   * call never does, so one that is refused for want of a check sends nothing. An active token
   * says nothing about its permissions: see `auditPermissions`.
   */
  async verify(
    given: Context,
    credentialAlias: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<VerifyResult> {
    const refuse = (state: "refused" | "unknown", ...reasons: string[]) => ({ state, reasons });
    const context = requireContext(given);
    const { grants, http, clock, store } = this.#p;
    const held = grants.holdings(context);
    if ("reason" in held) return refuse("refused", held.reason);
    if (held.grant.role !== "operator") return refuse("refused", "role_not_allowed");
    if (!http.synthetic) return refuse("refused", "live_not_enabled");
    const known = this.#credential(credentialAlias);
    // Another project's credential does not exist as far as this caller is concerned.
    if (
      known?.record.projectKey !== context.projectKey ||
      known.record.environment !== context.environment ||
      known.record.accountAlias !== held.grant.accountAlias
    ) {
      return refuse("refused", "unknown_credential");
    }
    const row = this.#generation(credentialAlias, generation);
    if (row === undefined) return refuse("refused", "unknown_credential");
    if (known.revoked) return refuse("refused", "credential_revoked");
    if (row["state"] === "retired") return refuse("refused", "generation_retired");
    const account = held.items.find((item) => item.ref.kind === "account")?.id;
    if (account == null) return refuse("refused", "account_not_granted");
    const secret = await this.#read(credentialAlias, generation, signal);
    if (secret === null) return refuse("unknown", "vault_fault");
    if (signal.aborted) return refuse("unknown", "verification_no_answer");

    const url = `${API_ROOT}${known.record.tokenType === "user" ? "/user" : `/accounts/${account}`}/tokens/verify`;
    const check = store.get(
      "UPDATE generations SET checks = checks + 1 WHERE alias = ? AND generation = ? RETURNING checks",
      ...[credentialAlias, generation],
    )?.["checks"];
    let seen: ReturnType<typeof readVerification>;
    try {
      const work = this.#ask(url, secret, signal);
      seen = readVerification(...(await untilAborted(work, signal)));
    } catch (error) {
      // The reason is dropped, as it could hold the token.
      const unreadable = error instanceof ShapeError || error instanceof SyntaxError;
      return refuse("unknown", unreadable ? "verification_unreadable" : "verification_no_answer");
    }
    const at = new Date(clock.now()).toISOString();
    const bad: string[] = [];
    if (!seen.active) bad.push("token_not_active");
    if (seen.notBefore !== null && at < seen.notBefore) bad.push("token_not_yet_valid");
    if (seen.expiresOn !== null && at >= seen.expiresOn) bad.push("token_expired");
    const result = store.transaction((): VerifyResult => {
      const now = this.#generation(credentialAlias, generation);
      if (this.#credential(credentialAlias)?.revoked !== false || now?.["state"] === "retired") {
        return refuse("refused", "credential_revoked");
      }
      // A newer check may have found that the token has ended since. Bad news always counts.
      if (bad.length === 0 && now?.["checks"] !== check) {
        return refuse("unknown", "newer_check_started");
      }
      store.run(
        `UPDATE generations SET state = CASE WHEN state = 'active' THEN 'active' ELSE ? END,
           fingerprint = ?, verifiedAt = ?, notBefore = ?, expiresOn = ?
         WHERE alias = ? AND generation = ?`,
        ...[bad.length === 0 ? "verified" : "staged", this.#fingerprint(secret)],
        ...[bad.length === 0 ? at : null, seen.notBefore, seen.expiresOn],
        ...[credentialAlias, generation],
      );
      return bad.length === 0 ? { state: "verified", reasons: [] } : refuse("refused", ...bad);
    });
    this.#endLeases();
    return result;
  }

  /** Rotation: the verified generation takes over, the old one ends and its calls are stopped. */
  activate(credentialAlias: string, generation: number): void {
    const { store } = this.#p;
    store.transaction(() => {
      const known = this.#credential(credentialAlias);
      const row = this.#generation(credentialAlias, generation);
      if (known === null || known.revoked || row?.["state"] !== "verified" || !this.#fresh(row)) {
        throw unavailable("generation is not verified");
      }
      store.run(
        `UPDATE generations SET state = CASE WHEN generation = ?1 THEN 'active' ELSE 'retired' END
         WHERE alias = ?2 AND generation <= ?1`,
        ...[generation, credentialAlias],
      );
      store.run(
        "UPDATE credentials SET active = ? WHERE alias = ?",
        ...[generation, credentialAlias],
      );
    });
    this.#endLeases();
  }

  /** Ends a credential for good and stops its running calls. A replacement needs a new alias. */
  revoke(credentialAlias: string): void {
    this.#p.store.run(
      "UPDATE credentials SET revokedAt = ? WHERE alias = ? AND revokedAt IS NULL",
      ...[new Date(this.#p.clock.now()).toISOString(), credentialAlias],
    );
    this.#endLeases();
  }

  /**
   * Compares the permissions an operator approved with the ones that were reported. Where the
   * report comes from is the operator's business. Without one the answer is unknown, not a pass.
   */
  auditPermissions(
    given: Context,
    credentialAlias: string,
    reported: { readonly permissions: readonly string[]; readonly observedAt: string } | null,
  ): PermissionAudit {
    const context = requireContext(given);
    const nothing = { reported: [], missing: [], excess: [], observedAt: null };
    const known = this.#credential(credentialAlias);
    if (
      "reason" in this.#p.grants.holdings(context) ||
      known?.revoked === true ||
      known?.record.projectKey !== context.projectKey ||
      known.record.environment !== context.environment
    ) {
      return { state: "denied", ...nothing };
    }
    if (reported === null) return { state: "unknown", ...nothing };
    const seen = [...new Set(list(permissionName, 1000)(reported.permissions))].sort();
    const wanted = known.record.permissions;
    const missing = wanted.filter((p) => !seen.includes(p)).sort();
    const excess = seen.filter((p) => !wanted.includes(p));
    return {
      state: missing.length + excess.length === 0 ? "matches" : "differs",
      ...{ reported: seen, missing, excess },
      observedAt: instant(reported.observedAt),
    };
  }

  // For the transport

  acquire(given: Context, descriptor: OperationDescriptor): Promise<CheckedLease> {
    return Promise.resolve().then(() => {
      const context = requireContext(given);
      const risk = this.#p.policy.riskOf(context, descriptor);
      const held = this.#p.grants.holdings(context);
      if ("reason" in held) throw unavailable(held.reason);
      const currentGrant = () => {
        const current = this.#p.grants.holdings(context);
        return !("reason" in current) && current.revision === held.revision;
      };
      const chosen = this.#choose(context, descriptor, USE[risk]);
      if (typeof chosen === "string") throw unavailable(chosen);
      // The plan may need a higher token than the operation. That is known once the intent is
      // stored, so signing can add one.
      const used = [chosen];
      const stop = new AbortController();
      const same = () =>
        currentGrant() &&
        used.every((one) => isSame(one, this.#choose(context, descriptor, one.record.use)));
      const now = this.#p.clock.now();
      for (const [old, { until }] of this.#leases) if (until <= now) this.#leases.delete(old);
      const inactive = () => stop.signal.aborted || !same();
      this.#leases.set(stop, { same, until: Date.parse(context.deadline) });
      return Object.freeze({
        generation: `generation-${chosen.generation}`,
        revoked: stop.signal,
        sign: (request: HttpRequest, call: MutationCall | null) =>
          this.#sign(context, descriptor, used, stop, currentGrant, request, call),
        scrub: async (value: Json) => {
          if (inactive()) throw unavailable("credential_rotated");
          const secrets: string[] = [];
          for (const { record, generation, fingerprint } of used) {
            const secret = await this.#read(record.alias, generation, stop.signal);
            // Without the token nobody can say that it is not in there.
            if (secret === null) throw unavailable("vault_fault");
            if (this.#fingerprint(secret) !== fingerprint) throw unavailable("credential_changed");
            secrets.push(secret);
          }
          if (inactive()) throw unavailable("credential_rotated");
          const held = this.#p.grants.holdings(context);
          if ("reason" in held) throw denied(held.reason);
          const ids = held.items.flatMap(({ pathIds }) =>
            Object.entries(pathIds).flatMap(([name, id]) => (isFolder({ name }) ? [] : id)),
          );
          return redact(value, { secrets, ids: [...new Set(ids)] });
        },
      });
    });
  }

  async #sign(
    context: Context,
    descriptor: OperationDescriptor,
    used: Chosen[],
    stop: AbortController,
    currentGrant: () => boolean,
    given: HttpRequest,
    givenCall: MutationCall | null,
  ): Promise<Readonly<Record<string, string>>> {
    // Copies, so that nothing can change while the vault answers.
    const call = structuredClone(givenCall);
    const { method, url, headers, body } = given;
    const copy = body === null || typeof body === "string" ? body : Uint8Array.from(body);
    const request = { method, url, headers: { ...headers }, body: copy };
    const checkGrant = () => {
      const signing = this.#check(context, descriptor, request, call);
      if (currentGrant()) return signing;
      // Preserve the more specific refusal when the target or its approval is no longer valid.
      const [target] = signing.targets;
      const [reason] = this.#p.policy.explain({
        context,
        descriptor,
        target: target ?? null,
        approval: call?.approval ?? null,
      });
      throw denied(reason ?? "grant_changed");
    };
    checkGrant();
    const wanted = () =>
      this.#choose(context, descriptor, USE[this.#p.policy.riskOf(context, descriptor)]);
    const chosen = wanted();
    if (typeof chosen === "string") throw unavailable(chosen);
    const before = used.find((one) => one.record.use === chosen.record.use);
    if (before === undefined) used.push(chosen);
    // Perhaps rotated by another process, which cannot stop this lease.
    else if (!isSame(before, chosen)) throw unavailable("credential_rotated");
    const secret = await this.#read(chosen.record.alias, chosen.generation, stop.signal);
    if (secret === null) {
      if (!currentGrant()) checkGrant();
      const now = wanted();
      if (typeof now === "string") throw unavailable(now);
      throw unavailable(stop.signal.aborted ? "credential_rotated" : "vault_fault");
    }
    // Someone changed the vault without a rotation, so nobody checked this token.
    if (this.#fingerprint(secret) !== chosen.fingerprint) throw unavailable("credential_changed");
    // The vault took a while. From here to the return nothing else can run in between.
    return this.#p.store.transaction(() => {
      const signing = checkGrant();
      const now = wanted();
      if (typeof now === "string") throw unavailable(now);
      if (stop.signal.aborted || !isSame(chosen, now)) throw unavailable("credential_rotated");
      const refusal = this.#p.policy.signing(signing);
      if (refusal !== null) throw denied(refusal);
      return { authorization: `Bearer ${secret}` };
    });
  }

  /**
   * Reads from the request itself what it is about. What the caller says about it is only
   * compared: the call of a change has to give exactly these bytes, and its digest is then
   * looked up in the approval.
   */
  #check(
    context: Context,
    descriptor: OperationDescriptor,
    request: HttpRequest,
    call: MutationCall | null,
  ) {
    const held = this.#p.grants.holdings(context);
    if ("reason" in held) throw denied(held.reason);
    const isGraphql = descriptor.transport === "graphql";
    if (descriptor.transport !== "rest" && !isGraphql) throw denied("transport_not_supported");
    // No change is made in GraphQL. What is approved is a REST call.
    if (isGraphql && isMutation(descriptor.risk)) throw denied("transport_not_supported");
    // A secret has a way of its own. No request that could hold one is signed here.
    if (descriptor.dataClass === "secret") throw denied("secret_not_signed_here");
    if (request.method !== descriptor.method) throw denied("method_differs");
    const headers = Object.keys(request.headers).map((name) => name.toLowerCase());
    if (
      headers.some((name) => !HEADERS.includes(name)) ||
      new Set(headers).size !== headers.length
    ) {
      throw denied("header_not_allowed");
    }
    const [address = "", query = "", ...rest] = request.url.split("?");
    const names = readPath(isGraphql ? "/graphql" : (descriptor.path ?? ""), address);
    if (names === null || rest.length > 0 || !/^[\x21-\x7e]*$/.test(query) || query.includes("#")) {
      throw denied("address_differs");
    }
    const { manifest, grants } = this.#p;
    const entry = manifest.list().find((one) => one.descriptor.id === descriptor.id);
    if (entry === undefined) throw denied("unknown_operation");
    const confine = entry.body?.confine;
    if (confine !== undefined) {
      // The address names only the account. Which part of it this is about is in the body.
      const id = confinedTo(confine, request.body);
      if (id === null) throw denied("body_differs");
      names.set(confine.targetId, id);
    }
    if (isGraphql) {
      const ids = query === "" ? graphqlIds(manifest, entry, request) : null;
      if (ids === null) throw denied("body_differs");
      for (const [name, id] of ids) names.set(name, id);
    }
    const inBody = isGraphql ? [...names.keys()] : confine === undefined ? [] : [confine.targetId];
    const targets = held.items
      .filter((item) => fits(descriptor, item, inBody))
      .filter((item) => [...names].every(([name, value]) => item.pathIds[name] === value))
      .map((item) => item.ref);
    if (targets.length === 0) throw denied("not_granted");
    if (!isMutation(descriptor.risk)) {
      if (call !== null) throw denied("call_not_expected");
      const problem = isGraphql ? null : readProblem(manifest, entry, query, request);
      if (problem !== null) throw denied(problem);
      return { context, descriptor, targets, requestDigest: null };
    }
    if (call?.operationId !== descriptor.id) throw denied("call_differs");
    try {
      requireSignable({ request, call, context, manifest, directory: grants });
    } catch {
      throw denied("call_differs");
    }
    return { context, descriptor, targets, requestDigest: requestDigest(call.proposed) };
  }

  /** The one credential for this use, or why there is none. It only looks in the store. */
  #choose(
    context: Context,
    descriptor: OperationDescriptor,
    use: CredentialRecord["use"],
  ): Chosen | string {
    const held = this.#p.grants.holdings(context);
    if ("reason" in held) return held.reason;
    if (!this.#p.http.synthetic) return "live_not_enabled";
    const found = this.#p.store
      .all("SELECT * FROM credentials WHERE revokedAt IS NULL")
      .map((row) => ({
        record: credentialRecord(JSON.parse(String(row["record"]))),
        active: row["active"],
      }))
      .filter(
        ({ record: r }) =>
          r.projectKey === context.projectKey &&
          r.environment === context.environment &&
          r.accountAlias === held.grant.accountAlias &&
          r.use === use,
      );
    const [only] = found;
    if (only === undefined) return "no_credential";
    if (found.length > 1) return "credential_ambiguous";
    const { record, active } = only;
    const row = typeof active === "number" ? this.#generation(record.alias, active) : undefined;
    if (row === undefined) return "credential_not_active";
    if (!this.#fresh(row)) return "credential_not_verified";
    if (!descriptor.permissionCandidates.some((p) => record.permissions.includes(p))) {
      return "credential_lacks_permission";
    }
    return { record, generation: Number(active), fingerprint: row["fingerprint"] };
  }

  #credential(credentialAlias: string): { record: CredentialRecord; revoked: boolean } | null {
    const row = this.#p.store.get("SELECT * FROM credentials WHERE alias = ?", credentialAlias);
    if (row === undefined) return null;
    return {
      record: credentialRecord(JSON.parse(String(row["record"]))),
      revoked: row["revokedAt"] !== null,
    };
  }

  #generation(credentialAlias: string, generation: number): Row | undefined {
    return this.#p.store.get(
      "SELECT * FROM generations WHERE alias = ? AND generation = ?",
      ...[credentialAlias, generation],
    );
  }

  #fresh({ verifiedAt, notBefore, expiresOn }: Row): boolean {
    const now = this.#p.clock.now();
    const at = new Date(now).toISOString();
    if (typeof verifiedAt !== "string") return false;
    const age = now - Date.parse(verifiedAt);
    return (
      age >= 0 &&
      age <= VERIFIED_FOR_MS &&
      (typeof notBefore !== "string" || at >= notBefore) &&
      (typeof expiresOn !== "string" || at < expiresOn)
    );
  }

  #fingerprint(secret: string): string {
    return createHash("sha256").update(`${this.#salt}\n${secret}`).digest("hex");
  }

  /** Null when the vault does not answer in time. Its own message could name the token. */
  async #read(name: string, generation: number, outer: AbortSignal): Promise<string | null> {
    const late = new AbortController();
    const cancel = this.#p.clock.after(VAULT_MS, () => {
      late.abort();
    });
    const signal = AbortSignal.any([outer, late.signal]);
    try {
      const secret = await untilAborted(this.#p.vault.read(name, generation, { signal }), signal);
      return TOKEN.test(secret) ? secret : null;
    } catch {
      return null;
    } finally {
      cancel();
    }
  }

  async #ask(url: string, secret: string, signal: AbortSignal): Promise<[number, string]> {
    const headers = { accept: "application/json", authorization: `Bearer ${secret}` };
    const request = { method: "GET", url, headers, body: null } as const;
    const { status, body } = await this.#p.http.send(request, signal);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of body) {
      size += part.byteLength;
      if (size > MAX_VERIFY_BYTES) throw new ShapeError("answer is too large", "");
      parts.push(part);
    }
    return [status, Buffer.concat(parts).toString("utf8")];
  }

  /** Ends every lease whose credential or grant is no longer the one it was made for. */
  #endLeases(): void {
    for (const [stop, { same }] of this.#leases) {
      if (same()) continue;
      this.#leases.delete(stop);
      stop.abort();
    }
  }
}

/** What the provider said about a token. Throws `ShapeError` when it said nothing usable. */
function readVerification(status: number, text: string) {
  const { success, result } = (JSON.parse(text) ?? {}) as { success?: unknown; result?: unknown };
  const { status: state, not_before, expires_on } = (result ?? {}) as Record<string, unknown>;
  const time = (value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(ms)) throw new ShapeError("bad time", "/result");
    return new Date(ms).toISOString();
  };
  // Without a state the provider said nothing about the token, for example during an outage.
  if (typeof state !== "string" && status !== 401 && status !== 403) {
    throw new ShapeError("no token state", "/result/status");
  }
  return {
    active: status === 200 && success === true && state === "active",
    notBefore: time(not_before),
    expiresOn: time(expires_on),
  };
}

/** What stands in an address in place of each placeholder. Null when it is another address. */
export function readPath(template: string, address: string): Map<string, string> | null {
  if (!/^(?:\/(?:[a-z0-9_.-]+|\{[a-z_]+\}))+$/.test(template)) return null;
  const pattern = template
    .replaceAll(".", "\\.")
    .replace(/\{[a-z_]+\}/g, "([A-Za-z0-9][A-Za-z0-9._-]*)");
  if (!address.startsWith(API_ROOT)) return null;
  const match = new RegExp(`^${pattern}$`).exec(address.slice(API_ROOT.length));
  if (match === null) return null;
  return new Map(placeholders(template).map((name, i) => [name, match[i + 1] ?? ""]));
}

/** Gives up when the signal says so, even if the other side ignores it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      reject(new Error("aborted"));
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop);
    });
  });
}
