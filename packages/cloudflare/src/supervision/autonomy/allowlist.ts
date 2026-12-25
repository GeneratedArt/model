import { type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  parseResourceRef,
  RESOURCE_REF_SCHEMA,
  type ResourceRef,
  refKey,
} from "../../core/contracts/index.ts";
import { digest, instant, list, object, oneOf, text } from "../../mcp/registry/catalogue/build.ts";
import type { Revisions } from "./gates.ts";

/** One operation on one resource, for a while, when one number crosses one line. */
export interface Rule {
  readonly id: string;
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly metric: string;
  readonly direction: "above" | "below";
  readonly threshold: number;
  /** A reading older than this is no reason to act. */
  readonly maxAgeMs: number;
  readonly cooldownMs: number;
  /** Most proposals within `windowMs`. One more stops everything. */
  readonly budget: number;
  readonly windowMs: number;
  readonly postcheck: string;
  readonly expiresAt: string;
}

export interface Allowlist {
  readonly projectKey: string;
  readonly author: string;
  readonly revisions: Revisions;
  readonly rules: readonly Rule[];
}

const HOUR = 3_600_000;
const ms = (maximum: number) => ({ type: "integer", minimum: 1000, maximum });
const id = { type: "string", maxLength: 80, pattern: "^[a-z][a-z0-9_.-]{0,79}$" };
const checkAllowlist = compileSchema<Allowlist>(
  object({
    projectKey: id,
    author: text(200),
    revisions: object({ toolsDigest: digest, policyDigest: digest, adapterDigest: digest }),
    rules: {
      ...list(
        object({
          ...{ id, operationId: id, target: RESOURCE_REF_SCHEMA, metric: id },
          ...{ direction: oneOf("above", "below"), threshold: { type: "number" } },
          ...{ maxAgeMs: ms(HOUR), cooldownMs: ms(24 * HOUR) },
          budget: { type: "integer", minimum: 1, maximum: 100 },
          ...{ windowMs: ms(7 * 24 * HOUR), postcheck: id, expiresAt: instant },
        }),
        50,
      ),
      minItems: 1,
    },
  }),
);

export const allowlistDigest = (list: Allowlist): Sha256 =>
  structuredDigest("cloudflare/autonomy-allowlist/v1", list);

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) Object.values(value).forEach(freeze);
  return Object.freeze(value);
}

/**
 * A frozen copy. `riskOf` is the reviewed risk of an operation, or null if there is none.
 * Anything above `DEV_WRITE` needs a person each time and can never be on a list.
 */
export function parseAllowlist(
  input: unknown,
  riskOf: (operationId: string) => string | null,
): Allowlist {
  const allowlist = structuredClone(checkAllowlist(input));
  const { rules } = allowlist;
  const bad = (reason: string) => new ConnectorError("invalid_request", reason);
  if (new Set(rules.map((r) => r.id)).size !== rules.length) throw bad("a rule appears twice");
  const pairs = rules.map((r) => `${r.operationId} ${refKey(r.target)} ${r.metric}`);
  if (new Set(pairs).size !== pairs.length) throw bad("two rules are about the same thing");
  for (const { operationId, target } of rules) {
    parseResourceRef(target);
    if (riskOf(operationId) !== "DEV_WRITE")
      throw new ConnectorError("policy_denied", "the operation needs a person each time");
    if (target.environment !== "development" && target.environment !== "preview")
      throw new ConnectorError("policy_denied", "only development and preview can be listed");
  }
  return freeze(allowlist);
}
