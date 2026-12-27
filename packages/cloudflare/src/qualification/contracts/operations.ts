import type { OperationDescriptor, Risk } from "../../core/contracts/index.ts";
import { type Finding, Findings } from "./finding.ts";
import expected from "./fixtures/operations.v1.json" with { type: "json" };

interface Expected {
  readonly risk: Risk;
  /** How the provider's own client reads the list. Null when it does not have the endpoint. */
  readonly sdkPaging: "none" | "page" | "cursor" | null;
}

export const EXPECTED = expected.operations as Readonly<Record<string, Expected>>;

/** A method and a path without the names of its placeholders. */
export const keyOf = ({ method, path }: Pick<OperationDescriptor, "method" | "path">): string =>
  `${method ?? "LOCAL"} ${(path ?? "").replaceAll(/\{[^}]*\}/gu, "{}")}`;

/** A list the client reads in one go, but that the provider's schema pages. Checked by hand. */
export const PAGED_BY_SCHEMA_ONLY: readonly string[] = [
  "GET /accounts/{}/r2/buckets",
  "GET /accounts/{}/rulesets",
  "GET /zones/{}/rulesets",
  "GET /accounts/{}/subscriptions",
];

const RANK: readonly Risk[] = ["READ", "PLAN", "DEV_WRITE", "HIGH", "DESTRUCTIVE"];

/**
 * Compares the connector's operations with an account of them that was made separately. A risk
 * that is higher than expected is a finding too, because one of the two is wrong.
 */
export function compareOperations(descriptors: readonly OperationDescriptor[]): Finding[] {
  const findings = new Findings();
  const seen = new Set<string>();
  for (const descriptor of descriptors) {
    if (descriptor.transport !== "rest") continue;
    const { id, risk, pagination, permissionCandidates, disabledReason } = descriptor;
    const key = keyOf(descriptor);
    findings.expect(!seen.has(key), "endpoint_twice", id);
    seen.add(key);
    const known = EXPECTED[key];
    if (known === undefined) {
      findings.expect(false, "endpoint_unknown", id);
      continue;
    }
    findings.expect(RANK.indexOf(risk) >= RANK.indexOf(known.risk), "risk_too_low", id);
    findings.expect(RANK.indexOf(risk) <= RANK.indexOf(known.risk), "risk_too_high", id);
    const isPaged = !["single", "unpaged"].includes(pagination.mode);
    if (known.sdkPaging !== null) {
      const wanted = PAGED_BY_SCHEMA_ONLY.includes(key) ? "either" : known.sdkPaging;
      const style = !isPaged ? "none" : pagination.mode === "page" ? "page" : "cursor";
      findings.expect(wanted === "either" ? isPaged : style === wanted, "paging_differs", id);
    }
    // Some write permissions do not say so: "Domain API Gateway" is the partner of "… Read".
    const isWrite = (name: string) => !/\bread(?:-only)?\b/iu.test(name);
    if (risk !== "READ" && disabledReason === null) {
      findings.expect(permissionCandidates.some(isWrite), "write_without_write_permission", id);
    }
    if (permissionCandidates.length === 0) {
      findings.expect(disabledReason !== null, "enabled_without_permission", id);
    }
  }
  for (const key of Object.keys(EXPECTED)) {
    findings.expect(seen.has(key), "endpoint_missing", key);
  }
  return findings.found;
}
