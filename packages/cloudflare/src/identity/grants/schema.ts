import {
  environment,
  alias,
  flag,
  instant,
  integer,
  list,
  nullable,
  object,
  oneOf,
  operationName,
  type Parsed,
  type Parser,
  principal,
  projectKey,
  providerId,
  ShapeError,
  text,
  toolName,
} from "./shape.ts";
import { RESOURCE_KINDS } from "../../core/contracts/index.ts";

const revision = integer(1, 1_000_000_000);

export const ROLES = ["session", "operator", "reviewer"] as const;
export type Role = (typeof ROLES)[number];

/**
 * What the provider calls it where it gives no ID, such as a queue in a binding or a zone in a
 * Worker route. Null if that is not known, or if its ID is its name.
 */
const providerName = nullable(text(/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/));

const mapShape = object({
  schema: oneOf(["resource-map/1"]),
  projectKey,
  revision,
  accounts: list(object({ alias, id: providerId }), 50),
  zones: list(object({ alias, accountAlias: alias, id: providerId, name: providerName }), 500),
  resources: list(
    object({
      kind: oneOf(RESOURCE_KINDS),
      alias,
      /** A zone for what a zone owns, and an account for what an account owns. */
      scopeAlias: alias,
      environment,
      name: providerName,
      /**
       * What fills the placeholders of a path below the scope, outermost first. The last one is
       * the resource's own ID. Empty means that it does not exist yet and may be created.
       */
      path: list(object({ name: text(/^[a-z][a-z_]{0,39}$/), id: providerId }), 4),
      /** Folders of a bucket whose objects may be looked at. Null for everything else. */
      objectPrefixes: nullable(list(text(/^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/){1,10}$/), 50)),
    }),
    5000,
  ),
});
export type ResourceMap = Parsed<typeof mapShape>;

function unique(values: readonly string[], rule: string, path: string): void {
  if (new Set(values).size !== values.length) throw new ShapeError(rule, path);
}

/**
 * An alias stands for one thing, with two exceptions, because the provider's own names repeat: a
 * setting such as `ssl` exists in every zone, and the builds of a Worker go by its alias.
 */
function checkAliases({ accounts, zones, resources }: ResourceMap, path: string): void {
  const place = (r: ResourceMap["resources"][number]) =>
    [r.scopeAlias, r.environment, r.alias].join(" ");
  const workers = new Set(resources.filter((r) => r.kind === "worker").map(place));
  const settings = resources.filter((r) => r.kind === "zone_setting");
  const builds = resources.filter((r) => r.kind === "worker_build" && workers.has(place(r)));
  const others = resources.filter((r) => !settings.includes(r) && !builds.includes(r));
  const rule = "alias is used twice";
  unique(settings.map(place), rule, path);
  unique(builds.map(place), rule, path);
  const names = [...accounts, ...zones, ...others].map((x) => x.alias);
  unique([...names, ...new Set(settings.map((r) => r.alias))], rule, path);
}

/** Which provider IDs a project's aliases stand for. Private: it never reaches a model. */
export const resourceMap: Parser<ResourceMap> = (value, path = "") => {
  const map = mapShape(value, path);
  const { accounts, zones, resources } = map;
  checkAliases(map, path);
  unique(
    [...accounts, ...zones].map((x) => x.id),
    "ID is used twice",
    `${path}/accounts`,
  );
  const known = new Set(accounts.map((a) => a.alias));
  if (zones.some((z) => !known.has(z.accountAlias))) {
    throw new ShapeError("zone has no account", `${path}/zones`);
  }
  const zoneAliases = new Set(zones.map((z) => z.alias));
  for (const [i, r] of resources.entries()) {
    const at = `${path}/resources/${i}`;
    if (r.kind === "account" || r.kind === "zone") throw new ShapeError("reserved kind", at);
    if (!known.has(r.scopeAlias) && !zoneAliases.has(r.scopeAlias)) {
      throw new ShapeError("resource has no owner", at);
    }
    if (r.objectPrefixes !== null && r.kind !== "r2_bucket") {
      throw new ShapeError("only a bucket has folders", `${at}/objectPrefixes`);
    }
    const names = r.path.map((p) => p.name);
    unique(
      ["account_id", "zone_id", "object_prefixes", ...names],
      "placeholder is used twice",
      `${at}/path`,
    );
  }
  unique(
    resources.flatMap((r) =>
      r.path.length === 0 ? [] : [[r.kind, r.scopeAlias, ...r.path.map((p) => p.id)].join(" ")],
    ),
    "resource has two aliases",
    `${path}/resources`,
  );
  return map;
};

const grantShape = object({
  schema: oneOf(["project-grant/1"]),
  projectKey,
  principalId: principal,
  role: oneOf(ROLES),
  environment,
  accountAlias: alias,
  /** Whether the account itself may be the target, as it is for listing what it owns. */
  accountTarget: flag,
  zoneAliases: list(alias, 500),
  resourceAliases: list(alias, 5000),
  /** What a model may call, and what may then be asked of the provider. Both are needed. */
  allowedToolIds: list(toolName, 500),
  allowedOperationIds: list(operationName, 500),
  issuedAt: instant,
  expiresAt: instant,
  revision,
});
/** What one principal may touch in one project and environment. Anything not named is refused. */
export type ProjectGrant = Parsed<typeof grantShape>;

const MAX_GRANT_MS = 90 * 24 * 60 * 60 * 1000;

export const projectGrant: Parser<ProjectGrant> = (value, path = "") => {
  const grant = grantShape(value, path);
  const life = Date.parse(grant.expiresAt) - Date.parse(grant.issuedAt);
  if (life <= 0 || life > MAX_GRANT_MS) throw new ShapeError("bad lifetime", `${path}/expiresAt`);
  return grant;
};
