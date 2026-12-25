import { ALIAS_SCHEMA, type ResourceRef } from "../../core/contracts/index.ts";
import {
  accountOf,
  call,
  closed,
  conflict,
  FOREIGN,
  impact,
  NOTHING,
  rows,
  zoneOf,
  type ChangeKind,
  type Observer,
  type PlanDraft,
  type Reader,
  type Row,
  type StepCall,
} from "../planner/index.ts";
import { servedNow } from "../workers/index.ts";
import { recordsAt, requireGrant, routeCovers } from "./dns.ts";
import { hostname, pinned, registered, requireGranted, type NetworkPolicy } from "./policy.ts";

/** What the provider keeps: a route or domain names a Worker and never a version. */
type Pointer = { worker: string };
/** With a version, the change is only for the Worker while exactly that one has all traffic. */
type Spec = { worker: string; version?: string };
const spec = {
  ...closed({ worker: ALIAS_SCHEMA, version: ALIAS_SCHEMA }),
  required: ["worker"],
};

const workerRef = (target: ResourceRef, account: string, alias: string): ResourceRef => ({
  ...{ kind: "worker", alias, scopeAlias: account, environment: target.environment },
});

async function requireDeployed(
  reader: Reader,
  worker: ResourceRef,
  version: string | undefined,
): Promise<void> {
  const served = await servedNow(reader, worker);
  if (served === null) throw conflict("the Worker was never deployed");
  if (version === undefined) return;
  const [only, ...others] = served.filter(({ percent }) => percent > 0);
  const alias = reader.aliasOf("worker_version", worker.scopeAlias, String(only?.id));
  if (others.length > 0 || alias !== version) {
    throw conflict("the Worker does not serve all requests with the named version");
  }
}

/** The Worker, and the version if one is named, must be granted. */
function requireNamed(
  isGranted: (ref: ResourceRef) => boolean,
  worker: ResourceRef,
  version: string | undefined,
): void {
  requireGranted(isGranted, worker);
  if (version !== undefined) {
    requireGranted(isGranted, { ...worker, kind: "worker_version", alias: version });
  }
}

const versionNote = ({ worker, version }: Spec) =>
  version === undefined
    ? `it leads to whichever version of ${worker} has traffic`
    : `it is sent only while ${version} has all traffic; a later deployment changes what answers`;

/** One step that points something at a Worker, and back if there was another one before. */
function pointing(
  old: Pointer | null,
  next: Pointer,
  send: (to: Pointer) => StepCall,
  notes: readonly string[],
  affects: readonly ResourceRef[],
): PlanDraft {
  if (old !== null) {
    return {
      steps: [
        {
          ...{ id: "point", ...send(next), recoverability: "reversible" },
          recovery: { ...send(old), notes: [`requests go to ${old.worker} again`] },
        },
      ],
      impact: impact(notes, affects),
      recoveryLimits: ["what the new Worker did meanwhile is not undone"],
    };
  }
  return {
    steps: [{ id: "point", ...send(next), recoverability: "forward_only", recovery: null }],
    impact: impact(notes, affects),
    recoveryLimits: ["it stays connected; removing it is a destructive change"],
  };
}

export function routeKind(policy: NetworkPolicy): ChangeKind {
  const find = async (reader: Reader, target: ResourceRef) => {
    const entry = registered(policy.routes, target);
    const { label, path, account } = entry;
    const host = await hostname(reader, zoneOf(target), label);
    const pattern = `${host}${path}`;
    const all = rows(await reader.read("workers.routes.list", zoneOf(target)));
    const route = all.find((one) => one["pattern"] === pattern);
    return {
      host,
      pattern,
      account,
      all,
      route,
      patternAt: pinned(policy, { use: "name", entry }),
    };
  };
  const observe: Observer = async (reader, target) => {
    const { pattern, account, route, patternAt } = await find(reader, target);
    const state = workerState(reader, account, route, "script");
    return { state, outputs: { [patternAt]: pattern } };
  };
  /** What must hold until the step is sent, or the route would lead nowhere. */
  const requireUseful = async (
    reader: Reader,
    target: ResourceRef,
    { worker, version }: Spec,
    isThere: boolean,
    { host, account, route }: Awaited<ReturnType<typeof find>>,
  ) => {
    await requireDeployed(reader, workerRef(target, account, worker), version);
    const records = await recordsAt(reader, zoneOf(target), host);
    if (!records.some((record) => record["proxied"] === true)) {
      throw conflict("the route's name has no proxied DNS record, so it would never match");
    }
    if (isThere) requireGrant(reader, target, route?.["id"]);
  };
  const kind: ChangeKind<Spec> = {
    ...{ kind: "worker.route", targetKind: "worker_route", baseline: "route", spec },
    observers: { route: observe },
    screen({ target, spec: next, isGranted }) {
      const { account } = registered(policy.routes, target);
      if (next !== null)
        requireNamed(isGranted, workerRef(target, account, next.worker), next.version);
    },
    async plan({ target, spec: next, before, reader }) {
      const old = before as Pointer | null;
      if (old?.worker === next.worker) {
        // Nothing to send, but it must not look as if another version were the named one.
        await requireDeployed(
          reader,
          workerRef(target, registered(policy.routes, target).account, next.worker),
          next.version,
        );
        return NOTHING;
      }
      if (old?.worker === FOREIGN) throw conflict("the route leads to a Worker without an alias");
      const found = await find(reader, target);
      const { host, account, all, route, patternAt } = found;
      await requireUseful(reader, target, next, old !== null, found);
      const others = all.filter((one) => one !== route && routeCovers(one["pattern"], host));
      const operation = old === null ? "workers.routes.create" : "workers.routes.update";
      const send = (to: Pointer) => {
        const script = { $id: "script_name", of: { ...workerRef(target, account, to.worker) } };
        const body = { pattern: { $see: "route", of: { ...target }, output: patternAt }, script };
        return call(
          operation,
          target,
          body,
          "route",
          { worker: to.worker },
          `route to ${to.worker}`,
        );
      };
      const notes = [
        ...(others.length > 0 ? [`${others.length} other routes match this name too`] : []),
        "requests that reached the origin before now run the Worker",
        versionNote(next),
      ];
      return pointing(old, next, send, notes, affected(target, account, old, next));
    },
    async recheck({ target, spec: next, state, reader }) {
      await requireUseful(reader, target, next, state !== null, await find(reader, target));
    },
  };
  return kind;
}

export function domainKind(policy: NetworkPolicy): ChangeKind {
  const zoneRef = (target: ResourceRef): ResourceRef => {
    const { zone } = registered(policy.domains, target);
    return { kind: "zone", alias: zone, scopeAlias: zone, environment: target.environment };
  };
  const find = async (reader: Reader, target: ResourceRef) => {
    const zone = zoneRef(target);
    const entry = registered(policy.domains, target);
    const name = await hostname(reader, zone, entry.label);
    const nameAt = pinned(policy, { use: "name", entry });
    const list = await reader.read("workers.domains.list", accountOf(target), { hostname: name });
    return { zone, name, nameAt, domain: rows(list).find((one) => one["hostname"] === name) };
  };
  const observe: Observer = async (reader, target) => {
    const { name, nameAt, domain } = await find(reader, target);
    const state = workerState(reader, target.scopeAlias, domain, "service");
    return { state, outputs: { [nameAt]: name } };
  };
  const requireFree = async (
    reader: Reader,
    target: ResourceRef,
    { worker, version }: Spec,
    isThere: boolean,
  ) => {
    await requireDeployed(reader, workerRef(target, target.scopeAlias, worker), version);
    const found = await find(reader, target);
    if (!isThere && (await recordsAt(reader, found.zone, found.name)).length > 0) {
      throw conflict("the name already has DNS records, which attaching would replace");
    }
    return found;
  };
  const kind: ChangeKind<Spec> = {
    ...{ kind: "worker.domain", targetKind: "worker_domain", baseline: "domain", spec },
    observers: { domain: observe },
    screen({ target, spec: next, isGranted }) {
      if (next === null) return;
      requireNamed(isGranted, workerRef(target, target.scopeAlias, next.worker), next.version);
    },
    async plan({ target, spec: next, before, reader }) {
      const old = before as Pointer | null;
      if (old?.worker === next.worker) {
        // Nothing to send, but it must not look as if another version were the named one.
        await requireDeployed(
          reader,
          workerRef(target, target.scopeAlias, next.worker),
          next.version,
        );
        return NOTHING;
      }
      if (old?.worker === FOREIGN) throw conflict("the domain leads to a Worker without an alias");
      const { zone, nameAt } = await requireFree(reader, target, next, old !== null);
      const send = (to: Pointer) => {
        const body = {
          hostname: { $see: "domain", of: { ...target }, output: nameAt },
          service: {
            ...{ $id: "script_name", of: { ...workerRef(target, target.scopeAlias, to.worker) } },
          },
          zone_id: { $id: "zone_id", of: { ...zone } },
        };
        const summary = `domain to ${to.worker}`;
        return call(
          "workers.domains.attach",
          target,
          body,
          "domain",
          { worker: to.worker },
          summary,
        );
      };
      const notes = [
        ...(old === null ? ["the provider also creates a DNS record and a certificate"] : []),
        "the whole name is served by the Worker, and there is no origin behind it",
        versionNote(next),
      ];
      return pointing(old, next, send, notes, affected(target, target.scopeAlias, old, next));
    },
    async recheck({ target, spec: next, state, reader }) {
      await requireFree(reader, target, next, state !== null);
    },
  };
  return kind;
}

function workerState(reader: Reader, account: string, found: Row | undefined, field: string) {
  if (found === undefined) return null;
  const script = found[field];
  const alias = typeof script === "string" ? reader.aliasOf("worker", account, script) : null;
  return { worker: alias ?? FOREIGN };
}

const affected = (target: ResourceRef, account: string, old: Pointer | null, next: Pointer) =>
  [...(old === null ? [] : [old.worker]), next.worker].map((one) =>
    workerRef(target, account, one),
  );
