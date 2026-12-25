import { canonicalize } from "@generatedart/contracts";
import {
  operationKey,
  type UpstreamDocument,
  type UpstreamOperation,
  type UpstreamPin,
} from "./upstream.ts";

export type Drift =
  | "missing"
  | "renamed"
  | "deprecated"
  | "access_expanded"
  | "access_reduced"
  | "plans_changed"
  | "parameters_changed"
  | "request_changed"
  | "response_changed"
  | "paging_changed"
  | "overlap_changed";

export interface DriftReport {
  readonly pinnedRevision: string;
  readonly unchanged: number;
  /** By `METHOD /path`. Every operation listed here is turned off until it is reviewed. */
  readonly changed: Readonly<Record<string, readonly Drift[]>>;
}

const same = (a: unknown, b: unknown) => canonicalize(a) === canonicalize(b);

export function compare(before: UpstreamOperation, after: UpstreamOperation | null): Drift[] {
  if (after === null) return ["missing"];
  const extra = (a: readonly string[], b: readonly string[]) => a.some((one) => !b.includes(one));
  // The digests cover the parameters and fields as well. The narrower reasons say where to look.
  const checks: [Drift, boolean][] = [
    ["renamed", before.operationId !== after.operationId],
    ["deprecated", before.deprecated !== after.deprecated],
    ["access_expanded", extra(after.permissions, before.permissions)],
    ["access_reduced", extra(before.permissions, after.permissions)],
    ["plans_changed", !same(before.plans, after.plans)],
    ["parameters_changed", !same(before.parameters, after.parameters)],
    ["request_changed", before.requestDigest !== after.requestDigest],
    ["response_changed", before.responseDigest !== after.responseDigest],
    ["paging_changed", !same([before.itemsAt, before.pageInfo], [after.itemsAt, after.pageInfo])],
    ["overlap_changed", !same(before.overlaps, after.overlaps)],
  ];
  return checks.filter(([, changed]) => changed).map(([name]) => name);
}

/** Compares the pinned operations with a newer document. New operations are not reported. */
export function detectDrift(pin: UpstreamPin, current: UpstreamDocument): DriftReport {
  const changed: Record<string, Drift[]> = {};
  for (const [key, before] of Object.entries(pin.operations)) {
    const [method = "", path = ""] = key.split(" ");
    const found = compare(before, current.operation(method, path));
    if (found.length > 0) changed[operationKey(method, path)] = found;
  }
  const count = Object.keys(pin.operations).length;
  return {
    pinnedRevision: pin.revision,
    unchanged: count - Object.keys(changed).length,
    changed,
  };
}
