import { readFileSync } from "node:fs";

export const ROLES = ["collector", "artist", "gallery", "curator", "steward"] as const;
export type Role = (typeof ROLES)[number];
export type Guard = "anonymous" | "session" | "internal" | `role:${Role}`;

export interface Route {
  route: string;
  guard: Guard;
  file: string;
  line: number;
  /** Who the handler compares with the caller, after the guard. */
  owner: "user" | "wallet" | null;
  /** Roles that pass the owner comparison without owning the resource. */
  override: Role[];
  resource: "artist" | "project" | "edition" | "gallery" | null;
  /** Project states in which the handler continues. Null means any. */
  states: string[] | null;
  writes: string[];
  queues: string[];
  audit: boolean;
  external: string[];
}
export interface Matrix {
  schema: "generatedart.api-matrix/v1";
  repository: string;
  revision: string;
  note: string;
  roles: Role[];
  blobs: Record<string, string>;
  /** `app.use` calls in order. Without them no session or rate limit applies. */
  middleware: string[];
  routes: Route[];
}

export function loadMatrix(
  file: URL | string = new URL("../routes.json", import.meta.url),
): Matrix {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Matrix;
  const schema: string = parsed.schema;
  if (schema !== "generatedart.api-matrix/v1") throw new Error("unsupported matrix");
  const names = parsed.routes.map((r) => r.route);
  if (new Set(names).size !== names.length) throw new Error("duplicate route");
  return parsed;
}

export interface Actor {
  kind: "anonymous" | "user" | "service";
  id: string | null;
  role: Role | null;
  wallet: string | null;
}
export interface Resource {
  ownerId: string | null;
  ownerWallet: string | null;
  state: string | null;
}

export type Verdict = { allow: true } | { allow: false; status: 401 | 403 | 404 | 409; at: string };

const rank = (role: Role | null) => (role === null ? -1 : ROLES.indexOf(role));

/** Applies one row in the handler's own order: guard, lookup, owner, state. */
export function decide(route: Route, actor: Actor, resource: Resource | null): Verdict {
  const no = (status: 401 | 403 | 404 | 409, at: string): Verdict => ({
    allow: false,
    status,
    at,
  });
  if (route.guard === "internal") {
    if (actor.kind !== "service") return no(403, "guard");
  } else if (route.guard !== "anonymous") {
    if (actor.kind !== "user" || actor.id === null) return no(401, "guard");
    if (route.guard !== "session") {
      const needed = ROLES.indexOf(route.guard.slice("role:".length) as Role);
      // The handler treats a session without a role as a collector.
      if (needed < 0 || rank(actor.role ?? "collector") < needed) return no(403, "guard");
    }
  }
  if (route.resource !== null) {
    if (!resource) return no(404, "resource");
    if (route.owner !== null) {
      const owns =
        route.owner === "user"
          ? resource.ownerId !== null && resource.ownerId === actor.id
          : resource.ownerWallet !== null &&
            resource.ownerWallet.toLowerCase() === actor.wallet?.toLowerCase();
      const mayOverride = actor.role !== null && route.override.includes(actor.role);
      if (!owns && !mayOverride) return no(403, "owner");
    }
    if (route.states && !route.states.includes(resource.state ?? ""))
      return no(route.route.startsWith("GET ") ? 404 : 409, "state");
  }
  return { allow: true };
}

export const PERSONAS: Record<string, Actor> = {
  anonymous: { kind: "anonymous", id: null, role: null, wallet: null },
  collector: { kind: "user", id: "u-collector", role: "collector", wallet: "0xc0" },
  artist: { kind: "user", id: "u-artist", role: "artist", wallet: "0xa0" },
  gallery: { kind: "user", id: "u-gallery", role: "gallery", wallet: "0x90" },
  curator: { kind: "user", id: "u-curator", role: "curator", wallet: "0xc1" },
  steward: { kind: "user", id: "u-steward", role: "steward", wallet: "0x50" },
  service: { kind: "service", id: null, role: null, wallet: null },
};

/** `yes`, or the refusal code, for a caller who does not own the resource. */
export function renderMatrix(matrix: Matrix): string {
  const names = Object.keys(PERSONAS);
  const rows = matrix.routes.map((route) => {
    const other: Resource = {
      ownerId: "u-other",
      ownerWallet: "0xff",
      state: route.states?.[0] ?? "live",
    };
    const owner = { ...other };
    const cells = Object.values(PERSONAS).map((actor) => {
      const v = decide(route, actor, other);
      if (v.allow) return "yes";
      const own = decide(route, actor, {
        ...owner,
        ownerId: actor.id,
        ownerWallet: actor.wallet,
      });
      return own.allow ? "own" : String(v.status);
    });
    return `| \`${route.route}\` | ${cells.join(" | ")} | ${route.states?.join(", ") ?? "any"} |`;
  });
  return [
    `| Route | ${names.join(" | ")} | State |`,
    `| --- | ${names.map(() => "---").join(" | ")} | --- |`,
    ...rows,
  ].join("\n");
}
