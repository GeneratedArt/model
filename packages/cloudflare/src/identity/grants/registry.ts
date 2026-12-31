import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type AliasDirectory,
  type Clock,
  ConnectorError,
  type Context,
  type OperationDescriptor,
  refKey,
  requireContext,
  type ResolvedTarget,
  type ResourceKind,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import { type KeyRing, UntrustedError } from "./envelope.ts";
import {
  isFolder,
  type ProjectGrant,
  projectGrant,
  type ResourceMap,
  resourceMap,
} from "./schema.ts";
import { type Parser, ShapeError } from "./shape.ts";
import type { IdentityStore, Row } from "./store.ts";

type Subject = Pick<Context, "projectKey" | "principalId" | "environment">;
type ManifestKind = "resource-map" | "project-grant";

/** One thing a caller was granted, with the provider IDs of its path. */
export interface Holding {
  readonly ref: ResourceRef;
  readonly pathIds: Readonly<Record<string, string>>;
  /** The placeholder of its own ID. Null for an account, a zone and what does not exist yet. */
  readonly own: string | null;
  /** Null for something that does not exist yet. */
  readonly id: string | null;
  /** What the provider calls it, if that is not its ID. */
  readonly name: string | null;
}

/** Everything one caller may touch now. */
export interface Holdings {
  readonly grant: ProjectGrant;
  /** Changes with any new grant or map. Decisions, approvals and cursors depend on it. */
  readonly revision: Sha256;
  readonly items: readonly Holding[];
}

/** The part of a grant that the tool registry (#69) reads. */
export interface GrantView {
  readonly projectKey: string;
  readonly principalId: string;
  readonly environment: Context["environment"];
  readonly allowedToolIds: ReadonlySet<string>;
  readonly expiresAt: string;
  readonly revision: string;
}

/** An ID that the provider made up. Any other ID is also the name of its thing. */
const OPAQUE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

const subjectOf = (g: Subject) => `${g.projectKey}/${g.principalId}/${g.environment}`;

export const placeholders = (path: string | null): string[] =>
  [...(path ?? "").matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1] ?? "");

/**
 * Whether an operation is about this thing. Its path must need nothing the thing lacks, and must
 * name the thing itself: otherwise a call about one resource would act on everything beside it.
 */
export function fits(
  descriptor: OperationDescriptor,
  holding: Holding,
  inBody: readonly string[] = [],
): boolean {
  const { targetKind, scope, path } = descriptor;
  // It runs here and is about whatever it is given, such as making a plan. Nothing is sent.
  if (descriptor.transport === "local" && scope === "none" && targetKind === null) return true;
  const kind = targetKind ?? (scope === "zone" ? "zone" : "account");
  const names = [...placeholders(path), ...inBody];
  return (
    holding.ref.kind === kind &&
    names.every((name) => holding.pathIds[name] !== undefined) &&
    (holding.own === null || names.includes(holding.own))
  );
}

/** Signed grants and resource maps. An alias means something only within one caller's grant. */
export class GrantRegistry implements AliasDirectory {
  readonly #store: IdentityStore;
  readonly #keys: KeyRing;
  readonly #clock: Pick<Clock, "now">;
  readonly #listeners = new Set<() => void>();
  /** Signatures that were checked, by the exact stored text. A changed row is checked again. */
  readonly #checked = new Map<string, { payload: unknown; digest: Sha256 } | null>();

  constructor(store: IdentityStore, keys: KeyRing, clock: Pick<Clock, "now">) {
    this.#store = store;
    this.#keys = keys;
    this.#clock = clock;
  }

  /** Calls `listener` after any grant or map changed in this process. */
  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  loadMap(envelope: unknown): void {
    const { payload, digest } = this.#keys.open(
      "resource-map",
      ["resource-map"],
      resourceMap,
      envelope,
    );
    this.#store.transaction(() => {
      this.#refuseConflicts(payload);
      this.#save("resource-map", payload.projectKey, payload.revision, digest, envelope);
    });
    this.#changed();
  }

  loadGrant(envelope: unknown): void {
    const { payload, digest, signer } = this.#keys.open(
      "project-grant",
      ["project-grant"],
      projectGrant,
      envelope,
    );
    if (signer === payload.principalId) throw new UntrustedError("nobody grants to themselves");
    this.#store.transaction(() => {
      // One principal has one role in a project, or a session could review its own work.
      for (const row of this.#latest("project-grant")) {
        const grant = this.#read(row, "project-grant", projectGrant)?.payload;
        if (
          grant?.projectKey === payload.projectKey &&
          grant.principalId === payload.principalId &&
          grant.role !== payload.role
        ) {
          throw new UntrustedError("principal has another role in this project");
        }
      }
      this.#save("project-grant", subjectOf(payload), payload.revision, digest, envelope);
    });
    this.#changed();
  }

  /** Ends a grant now. Only a newer revision can replace it. Returns whether there was one. */
  revokeGrant(subject: Subject, reason: string): boolean {
    return this.#revoke("project-grant", subjectOf(subject), reason);
  }
  revokeMap(projectKey: string, reason: string): boolean {
    return this.#revoke("resource-map", projectKey, reason);
  }

  /** What this caller holds, or the one reason why it holds nothing. For receipts, not callers. */
  holdings(given: Context): Holdings | { readonly reason: string } {
    const context = requireContext(given);
    const row = this.#latest("project-grant", subjectOf(context))[0];
    if (row === undefined) return { reason: "no_grant" };
    if (row["revokedAt"] !== null) return { reason: "grant_revoked" };
    const opened = this.#read(row, "project-grant", projectGrant);
    if (opened === null || subjectOf(opened.payload) !== subjectOf(context))
      return { reason: "grant_not_trusted" };
    const grant = opened.payload;
    const now = new Date(this.#clock.now()).toISOString();
    if (now < grant.issuedAt) return { reason: "grant_not_yet_valid" };
    if (now >= grant.expiresAt) return { reason: "grant_expired" };

    const mapRow = this.#latest("resource-map", context.projectKey)[0];
    const map =
      mapRow?.["revokedAt"] === null ? this.#read(mapRow, "resource-map", resourceMap) : null;
    if (map === null || map.payload.projectKey !== context.projectKey)
      return { reason: "no_resource_map" };
    const { accounts, zones, resources } = map.payload;
    const account = accounts.find((a) => a.alias === grant.accountAlias);
    if (account === undefined) return { reason: "unknown_account" };

    const { environment } = context;
    const items: Holding[] = [];
    const inAccount = { account_id: account.id };
    const scope = { scopeAlias: account.alias, environment };
    if (grant.accountTarget) {
      const ref: ResourceRef = { kind: "account", alias: account.alias, ...scope };
      items.push({ ref, pathIds: inAccount, own: null, id: account.id, name: null });
    }
    const scopes = new Map<string, Record<string, string>>([[account.alias, inAccount]]);
    for (const zone of zones) {
      if (zone.accountAlias !== account.alias || !grant.zoneAliases.includes(zone.alias)) continue;
      const pathIds = { ...inAccount, zone_id: zone.id };
      scopes.set(zone.alias, pathIds);
      items.push({
        ref: { kind: "zone", alias: zone.alias, scopeAlias: zone.alias, environment },
        pathIds,
        own: null,
        id: zone.id,
        name: zone.name,
      });
    }
    const granted = new Set(grant.resourceAliases);
    for (const { path, name, ...ref } of resources) {
      // What a zone owns also needs the zone itself to be granted.
      const within = scopes.get(ref.scopeAlias);
      if (within === undefined || ref.environment !== environment || !granted.has(ref.alias)) {
        continue;
      }
      items.push({
        ref,
        pathIds: { ...within, ...Object.fromEntries(path.map((p) => [p.name, p.id])) },
        own: path.at(-1)?.name ?? null,
        id: path.at(-1)?.id ?? null,
        name,
      });
    }
    return {
      grant,
      revision: structuredDigest("cloudflare-scope/v1", [opened.digest, map.digest]),
      items,
    };
  }

  /**
   * Turns an alias into provider IDs. An alias that does not exist and one that was not granted
   * get the same answer, so that a caller learns nothing about what else is there.
   */
  resolve(context: Context, ref: ResourceRef): ResolvedTarget | null {
    const held = this.holdings(context);
    if ("reason" in held) return null;
    const key = refKey(ref);
    const found = held.items.find((item) => refKey(item.ref) === key);
    return found === undefined ? null : { pathIds: found.pathIds, grantRevision: held.revision };
  }

  /** Names a reported thing, if the caller may see it. A shared account also reports others. */
  aliasOf(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    providerId: string,
  ): ResourceRef | null {
    return this.#only(this.#within(context, kind, scopeAlias).filter((h) => h.id === providerId));
  }

  /**
   * The same for places where the provider gives a name and no ID. It throws if it cannot tell,
   * because null means that the thing is not granted.
   */
  aliasOfName(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    name: string,
  ): ResourceRef | null {
    const held = this.#within(context, kind, scopeAlias);
    // An ID that the provider made up is not a name, also when it is asked for.
    const isUnnamed = (h: Holding) => h.name === null && h.id !== null && OPAQUE.test(h.id);
    const found = held.filter((h) => !isUnnamed(h) && (h.name ?? h.id) === name);
    if (found.length > 1 || (found.length === 0 && held.some(isUnnamed))) {
      throw new ConnectorError("operation_disabled", "the resource map does not tell these apart");
    }
    return this.#only(found);
  }

  /** Everything of a kind that the caller may see. A null scope means everywhere. */
  granted(context: Context, kind: ResourceKind, scopeAlias: string | null): ResourceRef[] {
    return this.#within(context, kind, scopeAlias).map((holding) => holding.ref);
  }

  #within(context: Context, kind: ResourceKind, scopeAlias: string | null): Holding[] {
    const held = this.holdings(context);
    if ("reason" in held) return [];
    // A zone is its own scope, but it is listed below its account.
    const isAccount = kind === "zone" && scopeAlias === held.grant.accountAlias;
    return held.items.filter(
      ({ ref }) =>
        ref.kind === kind && (scopeAlias === null || isAccount || ref.scopeAlias === scopeAlias),
    );
  }

  /** An ID or a name can fit two things in one scope. Guessing would name the wrong one. */
  #only(found: readonly Holding[]): ResourceRef | null {
    return found.length === 1 ? (found[0]?.ref ?? null) : null;
  }

  /** Keeps a relationship only if both ends may be seen. */
  visibleEdges<E extends { readonly from: ResourceRef; readonly to: ResourceRef }>(
    context: Context,
    edges: readonly E[],
  ): E[] {
    const held = this.holdings(context);
    const seen = new Set("reason" in held ? [] : held.items.map((item) => refKey(item.ref)));
    return edges.filter(({ from, to }) => seen.has(refKey(from)) && seen.has(refKey(to)));
  }

  /** For the tool registry. Null means no grant, whatever the reason. */
  view(context: Context): GrantView | null {
    const held = this.holdings(context);
    if ("reason" in held) return null;
    const { projectKey, principalId, environment, expiresAt, allowedToolIds } = held.grant;
    return {
      ...{ projectKey, principalId, environment, expiresAt },
      allowedToolIds: new Set(allowedToolIds),
      revision: held.revision,
    };
  }

  /** Newest revision per subject. An older one never comes back when the newest is revoked. */
  #latest(kind: ManifestKind, subject?: string): Row[] {
    return this.#store.all(
      `SELECT m.* FROM manifests m WHERE m.kind = ?1 AND (?2 IS NULL OR m.subject = ?2)
         AND m.revision = (
           SELECT max(revision) FROM manifests WHERE kind = m.kind AND subject = m.subject
         )`,
      kind,
      subject ?? null,
    );
  }

  /** Checks the signature of what is stored, so a changed file or a withdrawn key ends it. */
  #read<T>(row: Row, kind: ManifestKind, parse: Parser<T>): { payload: T; digest: Sha256 } | null {
    const stored = String(row["envelope"]);
    const key = `${kind}\n${stored}`;
    let found = this.#checked.get(key);
    if (found === undefined) {
      try {
        found = this.#keys.open(kind, [kind], parse, JSON.parse(stored));
      } catch (error) {
        const expected = [ShapeError, UntrustedError, SyntaxError];
        if (!expected.some((type) => error instanceof type)) throw error;
        found = null;
      }
      if (this.#checked.size > 1000) this.#checked.clear();
      this.#checked.set(key, found);
    }
    if (found === null) return null;
    // A signed manifest is valid only in its own row, or one subject's grant could stand for another's.
    const { projectKey, principalId, environment, revision } = found.payload as Subject & {
      revision: number;
    };
    const subject =
      kind === "resource-map" ? projectKey : subjectOf({ projectKey, principalId, environment });
    if (row["subject"] !== subject || row["revision"] !== revision) return null;
    return found as { payload: T; digest: Sha256 };
  }

  #save(kind: ManifestKind, subject: string, revision: number, digest: string, envelope: unknown) {
    const last = this.#latest(kind, subject)[0];
    if (last?.["digest"] === digest && last["revokedAt"] === null) return;
    if (last !== undefined && revision <= Number(last["revision"])) {
      throw new UntrustedError("revision is not newer than the last one");
    }
    this.#store.run(
      "INSERT INTO manifests VALUES (?, ?, ?, ?, ?, NULL, NULL)",
      ...[kind, subject, revision, digest, canonicalize(envelope)],
    );
  }

  #revoke(kind: ManifestKind, subject: string, reason: string): boolean {
    const changed = this.#store.run(
      "UPDATE manifests SET revokedAt = ?, reason = ? WHERE kind = ? AND subject = ? AND revokedAt IS NULL",
      ...[new Date(this.#clock.now()).toISOString(), reason, kind, subject],
    );
    this.#changed();
    return changed > 0;
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  /** Two projects may share an account or a zone, but never one resource. */
  #refuseConflicts(map: ResourceMap): void {
    const owners = (m: ResourceMap) => {
      const accounts = new Map(m.accounts.map((a) => [a.alias, a.id]));
      const zones = new Map(m.zones.map((z) => [z.alias, z.id]));
      return {
        zones: m.zones.map((z) => ({ id: z.id, account: accounts.get(z.accountAlias) })),
        resources: new Set(
          m.resources
            // A setting belongs to its zone and is shared like it. What does not exist has no owner.
            .filter((r) => r.kind !== "zone_setting" && r.path.length > 0)
            .map(({ kind, scopeAlias, path }) => {
              const scope = accounts.get(scopeAlias) ?? zones.get(scopeAlias) ?? "";
              const ids = path.filter((p) => !isFolder(p)).map((p) => p.id);
              return [kind, scope, ...ids].join(" ");
            }),
        ),
      };
    };
    const mine = owners(map);
    for (const row of this.#latest("resource-map")) {
      if (row["subject"] === map.projectKey) continue;
      const other = this.#read(row, "resource-map", resourceMap);
      // What a map that cannot be read claims is unknown, so nothing can be compared with it.
      if (other === null) throw new UntrustedError("another resource map cannot be read");
      const theirs = owners(other.payload);
      if ([...mine.resources].some((r) => theirs.resources.has(r))) {
        throw new UntrustedError("a resource belongs to another project");
      }
      if (
        mine.zones.some((z) => theirs.zones.some((t) => t.id === z.id && t.account !== z.account))
      ) {
        throw new UntrustedError("a zone has another account elsewhere");
      }
    }
  }
}
