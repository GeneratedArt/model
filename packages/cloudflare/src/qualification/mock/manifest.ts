import { type Json, canonical, sha256 } from "./json.ts";
import { ROUTES } from "./catalogue.ts";
import { seedDigest } from "./seed.ts";

/** What the mock knows about each endpoint, without any adapter's opinion. */
export function describeRoutes(): Json {
  return ROUTES.map((route) => ({
    operation: route.operation,
    method: route.method,
    template: route.template,
    permission: route.permission,
    mutation: route.mutation,
    paging: { ...route.paging },
    query: Object.fromEntries(Object.entries(route.query).map(([key, rule]) => [key, rule.source])),
    body: route.body === null ? null : Object.keys(route.body),
  }));
}

/** Compare these with `fixtures/manifest.v1.json`. A difference means the fixtures changed. */
export function fixtureDigests(expected: Json): {
  readonly seed: string;
  readonly routes: string;
  readonly expected: string;
} {
  return {
    seed: seedDigest(),
    routes: sha256(canonical(describeRoutes())),
    expected: sha256(canonical(expected)),
  };
}
