import type { ChangeKind } from "../planner/index.ts";
import { dnsKind } from "./dns.ts";
import { checkPolicy, type NetworkPolicy } from "./policy.ts";
import { securityKinds } from "./security.ts";
import { domainKind, routeKind } from "./workers.ts";

export { valuesOf } from "./policy.ts";
export type { AudienceType, NetworkPolicy, RecordType } from "./policy.ts";

/** The changes of #89. Requests can only name what the policy lists. */
export function networkKinds(value: NetworkPolicy): readonly ChangeKind[] {
  const policy = checkPolicy(value);
  return [dnsKind(policy), routeKind(policy), domainKind(policy), ...securityKinds(policy)];
}
