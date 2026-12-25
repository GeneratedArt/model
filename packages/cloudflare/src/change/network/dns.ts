import { ALIAS_SCHEMA, ConnectorError, type ResourceRef } from "../../core/contracts/index.ts";
import {
  call,
  closed,
  conflict,
  FOREIGN,
  impact,
  NOTHING,
  rows,
  zoneOf,
  type ChangeKind,
  type JsonObject,
  type Observer,
  type Reader,
  type Row,
} from "../planner/index.ts";
import { byAlias, hostname, normal, pinned, registered, type NetworkPolicy } from "./policy.ts";

type Spec = { pointsTo: string; ttl: number; proxied: boolean };

/** Every record of a name, whatever its type. */
export const recordsAt = async (reader: Reader, zone: ResourceRef, name: string): Promise<Row[]> =>
  rows(await reader.read("dns.records.list", zone, { "name.exact": name }));

/** Whether a route pattern such as `*.example.com/api/*` can match a host. */
export function routeCovers(pattern: unknown, host: string): boolean {
  if (typeof pattern !== "string") return false;
  const [own = ""] = pattern.replace(/^https?:\/\//, "").split("/");
  const escaped = own.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`, "i").test(host);
}

/** Creates or changes one registered record. */
export function dnsKind(policy: NetworkPolicy): ChangeKind {
  /** What else has the name must leave room for the record. Returns the routes that match it. */
  const requireRoom = async (
    reader: Reader,
    target: ResourceRef,
    { proxied }: Spec,
    { name, type, all, record }: Awaited<ReturnType<typeof find>>,
  ): Promise<Row[]> => {
    const others = all.filter((one) => one !== record);
    if (others.some((one) => type === "CNAME" || one["type"] === "CNAME")) {
      throw conflict("a CNAME cannot share its name with another record");
    }
    const isApex = registered(policy.records, target).label === "@";
    if (!isApex && others.some((one) => one["type"] === "NS")) {
      throw conflict("the name is delegated to other name servers");
    }
    const routes = rows(await reader.read("workers.routes.list", zoneOf(target))).filter((one) =>
      routeCovers(one["pattern"], name),
    );
    if (routes.length > 0 && !proxied && type !== "TXT") {
      throw conflict("Worker routes of this name need a proxied record");
    }
    return routes;
  };
  const find = async (reader: Reader, target: ResourceRef) => {
    const entry = registered(policy.records, target);
    const { label, type } = entry;
    const name = await hostname(reader, zoneOf(target), label);
    const all = await recordsAt(reader, zoneOf(target), name);
    const own = all.filter((record) => record["type"] === type);
    if (own.length > 1) throw conflict("the name has several records of this type");
    return { name, type, all, record: own[0], nameAt: pinned(policy, { use: "name", entry }) };
  };
  const observe: Observer = async (reader, target) => {
    const { name, type, record, nameAt } = await find(reader, target);
    const targets = policy.targets.filter((one) => one.type === type);
    const outputs = Object.fromEntries([
      [nameAt, name],
      ...targets.map((entry) => [pinned(policy, { use: "target", entry }), entry.value]),
    ]) as Record<string, string>;
    if (record === undefined) return { state: null, outputs };
    const content = normal(type, record["content"]);
    const known = targets.find(({ value }) => normal(type, value) === content);
    return {
      state: {
        pointsTo: known?.alias ?? FOREIGN,
        ttl: typeof record["ttl"] === "number" ? record["ttl"] : 1,
        proxied: record["proxied"] === true,
      },
      outputs,
    };
  };

  const kind: ChangeKind<Spec> = {
    ...{ kind: "dns.record", targetKind: "dns_record", baseline: "record" },
    observers: { record: observe },
    spec: closed({
      // A target of the network policy, and no resource. Tools check fields that end in "Alias"
      // against the grant, so this one is not called that.
      pointsTo: ALIAS_SCHEMA,
      // 1 lets the provider choose.
      ttl: { enum: [1, 60, 300, 3600, 86_400] },
      proxied: { type: "boolean" },
    }),
    screen({ target, spec }) {
      const { type } = registered(policy.records, target);
      if (spec === null) return;
      const wanted = byAlias(policy.targets, spec.pointsTo);
      const refuse = (what: string) => new ConnectorError("invalid_request", what);
      if (wanted.type !== type) throw refuse(`the target is not for a record of type ${type}`);
      if (type === "TXT" && spec.proxied) throw refuse("a TXT record cannot be proxied");
      if (spec.proxied && spec.ttl !== 1) throw refuse("the provider sets the TTL if proxied");
    },
    async plan({ target, spec, before, reader }) {
      const found = await find(reader, target);
      const { name, type, record, nameAt } = found;
      const wanted = byAlias(policy.targets, spec.pointsTo);
      if (type === "CNAME" && normal(type, wanted.value) === name) {
        throw new ConnectorError("invalid_request", "the record would point to itself");
      }
      const routes = await requireRoom(reader, target, spec, found);
      const old = before as Spec | null;
      if (old !== null && (Object.keys(spec) as (keyof Spec)[]).every((k) => old[k] === spec[k])) {
        return NOTHING;
      }
      if (old?.proxied === true && !spec.proxied) {
        throw new ConnectorError("policy_denied", "this would publish the address of the origin");
      }

      const see = (output: string): JsonObject => ({ $see: "record", of: { ...target }, output });
      const send = (operation: string, to: Spec, summary: string) => {
        const { ttl, proxied } = to;
        const entry = byAlias(policy.targets, to.pointsTo);
        const content = see(pinned(policy, { use: "target", entry }));
        const body = { type, name: see(nameAt), content, ttl, proxied };
        return call(operation, target, body, "record", { ...to }, summary);
      };
      const notesOf = (from: Spec | null, { proxied }: Spec) => {
        const wait =
          from === null ? "an hour or longer, if a resolver kept its absence" : seconds(from);
        return [
          `resolvers may give the old answer for ${wait}`,
          ...(routes.length > 0 ? [`${routes.length} Worker routes match this name`] : []),
          ...(proxied ? ["the origin must accept the zone's TLS mode"] : []),
          ...(proxied || type === "TXT"
            ? []
            : ["anybody can look the target up and reach it without the zone's protection"]),
        ];
      };
      const notes = notesOf(old, spec);
      const summary = `${type} to ${spec.pointsTo}, ${spec.proxied ? "proxied" : "DNS only"}`;
      if (old === null) {
        return {
          steps: [
            {
              ...{ id: "create", ...send("dns.records.create", spec, summary) },
              ...{ recoverability: "forward_only", recovery: null },
            },
          ],
          impact: impact(notes),
          recoveryLimits: ["the new record stays; removing it is a destructive change"],
        };
      }
      if (old.pointsTo === FOREIGN) {
        throw conflict("the present target is not in the policy, so it could not be restored");
      }
      requireGrant(reader, target, record?.["id"]);
      return {
        steps: [
          {
            ...{ id: "update", ...send("dns.records.update", spec, summary) },
            recoverability: "reversible",
            recovery: {
              ...send("dns.records.update", old, `back to ${old.pointsTo}`),
              notes: notesOf(spec, old),
            },
          },
        ],
        impact: impact(notes),
        recoveryLimits: ["resolvers may keep the new answer after a recovery"],
      };
    },
    async recheck({ target, spec, state, reader }) {
      const found = await find(reader, target);
      await requireRoom(reader, target, spec, found);
      if (state !== null) requireGrant(reader, target, found.record?.["id"]);
    },
  };
  return kind;
}

const seconds = ({ ttl }: Spec) => `${ttl === 1 ? 300 : ttl} seconds`;

/** Changing something needs its ID, which has to be the one the grant means by this alias. */
export function requireGrant(reader: Reader, target: ResourceRef, id: unknown): void {
  if (reader.aliasOf(target.kind, target.scopeAlias, String(id)) !== target.alias) {
    throw new ConnectorError("policy_denied", "the present resource is not the granted one");
  }
}
