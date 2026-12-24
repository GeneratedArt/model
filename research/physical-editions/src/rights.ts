import {
  type Infer,
  code,
  digest,
  nullable,
  obj,
  oneOf,
  timestamp,
} from "@generatedart/evaluation-protocol";

export const ROUTES = ["print", "exhibition"] as const;
export type Route = (typeof ROUTES)[number];

/** Written permission from the rights holder. Owning a token or a print does not grant it. */
export const grant = obj({
  id: code,
  route: oneOf(...ROUTES),
  masterDigest: digest,
  from: timestamp,
  until: nullable(timestamp),
  revokedAt: nullable(timestamp),
  /** Digest of the private document. The document itself is never stored here. */
  evidence: digest,
});
export type Grant = Infer<typeof grant>;

export interface Permission {
  /** What was asked about. An answer for one route or master says nothing about another. */
  route: Route;
  masterDigest: string;
  allowed: boolean;
  reason:
    "granted" | "no_grant" | "grant_for_another_master" | "not_started" | "expired" | "revoked";
  until: string | null;
}

/** A grant for one route never implies the other. */
export function permission(
  grants: Grant[],
  route: Route,
  masterDigest: string,
  now: Date,
): Permission {
  const at = now.toISOString();
  const no = (reason: Permission["reason"]): Permission => ({
    route,
    masterDigest,
    allowed: false,
    reason,
    until: null,
  });
  const forRoute = grants.map((g, i) => grant.check(g, `/${i}`)).filter((g) => g.route === route);
  if (forRoute.length === 0) return no("no_grant");
  const mine = forRoute.filter((g) => g.masterDigest === masterDigest);
  if (mine.length === 0) return no("grant_for_another_master");
  const live = mine.find(
    (g) =>
      g.from <= at &&
      (g.until === null || g.until > at) &&
      (g.revokedAt === null || g.revokedAt > at),
  );
  if (live !== undefined) {
    return { route, masterDigest, allowed: true, reason: "granted", until: live.until };
  }
  if (mine.some((g) => g.revokedAt !== null && g.revokedAt <= at)) return no("revoked");
  return no(mine.some((g) => g.from > at) ? "not_started" : "expired");
}
