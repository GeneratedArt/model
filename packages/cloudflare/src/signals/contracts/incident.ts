import { isTimestamp, structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  ENVIRONMENTS,
  type Environment,
  type Schema,
} from "../../core/contracts/index.ts";
import { compareText, DIGEST_SCHEMA, EVIDENCE_CLASS_SCHEMA, PROJECT_SCHEMA } from "./signal.ts";
import { toMs } from "./time.ts";

/** There is no level for certain. */
export const CONFIDENCE = ["low", "medium", "high"] as const;

export interface Hypothesis {
  readonly id: string;
  readonly statement: string;
  readonly confidence: (typeof CONFIDENCE)[number];
  /** Always false. The lists below are observations that agree or disagree, not proof. */
  readonly causeEstablished: false;
  readonly supporting: readonly string[];
  readonly contradicting: readonly string[];
  readonly missing: readonly string[];
}

export interface Incident {
  readonly version: 1;
  readonly fingerprint: Sha256;
  readonly project: string;
  readonly environment: Environment;
  /** Resource aliases are only unique inside it. */
  readonly scopeAlias: string;
  readonly condition: string;
  readonly affectedAliases: readonly string[];
  readonly firstSeen: string;
  readonly lastSeen: string;
  /** `unverified` means it was open and the latest samples are missing or stale. */
  readonly status: "open" | "unverified" | "recovered";
  /** Digests of the signals that opened, continued or closed it. */
  readonly signals: readonly Sha256[];
  readonly hypotheses: readonly Hypothesis[];
  /** The previous incident of the same condition and scope, when this one came back. */
  readonly revivedFrom: Sha256 | null;
  readonly evidenceClass: "synthetic" | "observed";
}

const ID_SCHEMA = { type: "string", pattern: "^[a-z][a-z0-9_]{1,63}$" } as const;
const LINES_SCHEMA = {
  type: "array",
  maxItems: 200,
  items: { type: "string", minLength: 1, maxLength: 300 },
} as const;

export const INCIDENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    ...["version", "fingerprint", "project", "environment", "scopeAlias", "condition"],
    ...[
      "affectedAliases",
      "firstSeen",
      "lastSeen",
      "status",
      "signals",
      "hypotheses",
      "revivedFrom",
    ],
    "evidenceClass",
  ],
  properties: {
    version: { const: 1 },
    fingerprint: DIGEST_SCHEMA,
    project: PROJECT_SCHEMA,
    environment: { enum: [...ENVIRONMENTS] },
    scopeAlias: ALIAS_SCHEMA,
    condition: ID_SCHEMA,
    affectedAliases: {
      ...{ type: "array", items: ALIAS_SCHEMA, minItems: 1, maxItems: 50, uniqueItems: true },
    },
    firstSeen: { type: "string" },
    lastSeen: { type: "string" },
    status: { enum: ["open", "unverified", "recovered"] },
    signals: { type: "array", items: DIGEST_SCHEMA, minItems: 1, maxItems: 5000 },
    hypotheses: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          ...["id", "statement", "confidence", "causeEstablished", "supporting"],
          ...["contradicting", "missing"],
        ],
        properties: {
          id: ID_SCHEMA,
          statement: { type: "string", minLength: 1, maxLength: 400 },
          confidence: { enum: [...CONFIDENCE] },
          causeEstablished: { const: false },
          supporting: LINES_SCHEMA,
          contradicting: LINES_SCHEMA,
          missing: LINES_SCHEMA,
        },
      },
    },
    revivedFrom: { anyOf: [DIGEST_SCHEMA, { type: "null" }] },
    evidenceClass: EVIDENCE_CLASS_SCHEMA,
  },
} satisfies Schema;
const check = compileSchema<Incident>(INCIDENT_SCHEMA);

/**
 * Same project, environment, scope, condition, resources and first moment: same incident. Later samples,
 * repeated alerts and the order of the input do not change it.
 */
export const incidentFingerprint = (
  incident: Pick<
    Incident,
    "project" | "environment" | "scopeAlias" | "condition" | "affectedAliases" | "firstSeen"
  >,
): Sha256 =>
  structuredDigest("cloudflare/incident/v1", {
    project: incident.project,
    environment: incident.environment,
    scopeAlias: incident.scopeAlias,
    condition: incident.condition,
    affectedAliases: [...incident.affectedAliases].sort(compareText),
    firstSeen: incident.firstSeen,
  });

export function parseIncident(value: unknown): Incident {
  const incident = check(value);
  const refuseIf = (wrong: boolean, rule: string) => {
    if (wrong) throw new ConnectorError("invalid_request", rule);
  };
  refuseIf(!isTimestamp(incident.firstSeen), "/firstSeen: not a UTC instant");
  refuseIf(!isTimestamp(incident.lastSeen), "/lastSeen: not a UTC instant");
  refuseIf(toMs(incident.lastSeen) < toMs(incident.firstSeen), "/lastSeen: before the start");
  incident.hypotheses.forEach((h, i) => {
    refuseIf(
      h.confidence !== "low" && h.supporting.length === 0,
      `/hypotheses/${i}: confidence without support`,
    );
    refuseIf(
      h.confidence === "high" && h.missing.length + h.contradicting.length > 0,
      `/hypotheses/${i}: high confidence with open questions`,
    );
  });
  refuseIf(
    incident.fingerprint !== incidentFingerprint(incident),
    "/fingerprint: does not match the content",
  );
  return incident;
}
