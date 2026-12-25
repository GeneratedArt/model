import { type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  type Environment,
  ENVIRONMENTS,
  RESOURCE_KINDS,
  type ResourceKind,
  type Schema,
} from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import type { Json } from "../mock/index.ts";

export const TRIAL_STEPS = ["create", "deploy", "rollback", "cleanup"] as const;
export type TrialStep = (typeof TRIAL_STEPS)[number];

/** One read whose answer somebody else already wrote down. */
export interface Sample {
  readonly id: string;
  readonly operationId: string;
  readonly target: { readonly kind: ResourceKind; readonly alias: string; readonly scope: string };
  /** Needed for a list, which is then read to its end. */
  readonly limit: number | null;
  /** What to compare, such as `[].name`. */
  readonly pick: string;
}

/**
 * Everything an owner has to agree to, and nothing else. It holds aliases and never an ID, a token
 * or a link. It lives outside the repository.
 */
export interface Scope {
  readonly schemaVersion: 1;
  readonly scopeRef: string;
  readonly mode: "real_read" | "dev_write";
  readonly projectKey: string;
  readonly environment: Environment;
  readonly accounts: readonly string[];
  readonly zones: readonly string[];
  readonly operations: readonly { readonly id: string; readonly descriptorDigest: Sha256 }[];
  readonly grant: {
    readonly ref: string;
    readonly revision: string;
    /** Exactly what the token may do. More is as wrong as less. */
    readonly permissions: readonly string[];
  };
  readonly window: { readonly from: string; readonly until: string };
  readonly requestCap: number;
  /** In millionths of a unit of the currency. */
  readonly costCap: { readonly micros: number; readonly currency: string };
  /** Where the evidence goes, by a name that only the host can resolve. */
  readonly outputRef: string;
  /** The answers of an independent source, by digest, fixed before the first read. */
  readonly evidenceDigest: Sha256 | null;
  readonly samples: readonly Sample[];
  readonly trials: {
    readonly count: number;
    /** Proof that a restore of this environment has worked before. */
    readonly restoreEvidence: Sha256;
    /** Which operations each step may send. Outside its step an operation does not pass. */
    readonly steps: Readonly<Record<TrialStep, readonly string[]>>;
    /**
     * Resources that existed before and that a trial may change, by the provider's path without
     * the account or zone, such as `queues/<id>`. It can never delete them. Everything else has to
     * be made by the trial itself. The scope then has one account and at most one zone, because
     * the same path is something else in another one.
     */
    readonly disposable: readonly string[];
  } | null;
}

const text: Schema = { type: "string", minLength: 1, maxLength: 200 };
const digest: Schema = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const instant: Schema = {
  type: "string",
  pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$",
};
const name: Schema = { type: "string", pattern: "^[a-z][a-z0-9_.-]{0,79}$" };
const count = (maximum: number, minimum = 1): Schema => ({ type: "integer", minimum, maximum });
const list = (items: Schema, maxItems: number, minItems = 0): Schema => ({
  ...{ type: "array", uniqueItems: true, minItems, maxItems, items },
});
const closed = (properties: Record<string, Schema>): Schema => ({
  ...{ type: "object", additionalProperties: false, properties },
  required: Object.keys(properties),
});
const orNull = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });

const checkScope = compileSchema<Scope>(
  closed({
    schemaVersion: { const: 1 },
    scopeRef: name,
    mode: { enum: ["real_read", "dev_write"] },
    projectKey: name,
    environment: { enum: [...ENVIRONMENTS] },
    accounts: list(ALIAS_SCHEMA, 10, 1),
    zones: list(ALIAS_SCHEMA, 50),
    operations: list(closed({ id: name, descriptorDigest: digest }), 100),
    grant: closed({ ref: name, revision: name, permissions: list(text, 50, 1) }),
    window: closed({ from: instant, until: instant }),
    requestCap: count(5000),
    costCap: closed({
      micros: count(1_000_000_000, 0),
      currency: { type: "string", pattern: "^[A-Z]{3}$" },
    }),
    outputRef: name,
    evidenceDigest: orNull(digest),
    samples: list(
      closed({
        id: name,
        operationId: name,
        target: closed({
          kind: { enum: [...RESOURCE_KINDS] },
          alias: ALIAS_SCHEMA,
          scope: ALIAS_SCHEMA,
        }),
        limit: orNull(count(100)),
        pick: { type: "string", maxLength: 200 },
      }),
      1000,
    ),
    trials: orNull(
      closed({
        count: count(100),
        restoreEvidence: digest,
        steps: closed(Object.fromEntries(TRIAL_STEPS.map((step) => [step, list(name, 20, 1)]))),
        disposable: list(
          { type: "string", pattern: "^[a-z0-9_]+(?:/[A-Za-z0-9_-]{1,100}){1,5}$" },
          20,
        ),
      }),
    ),
  }),
);

export const refuse = (reason: string): ConnectorError =>
  new ConnectorError("invalid_request", reason);

const LONGEST_WINDOW = 24 * 3_600_000;

/** Checks what the schema cannot say. A scope that is wider than its samples need is refused. */
export function parseScope(input: unknown): Scope {
  const scope = checkScope(input);
  const { mode, samples, trials, operations, window } = scope;
  const [from, until] = [Date.parse(window.from), Date.parse(window.until)];
  if (!(from < until) || until - from > LONGEST_WINDOW) throw refuse("/window: at most a day");
  if (new Set(samples.map(({ id }) => id)).size !== samples.length)
    throw refuse("/samples: an ID appears twice");
  if (new Set(operations.map(({ id }) => id)).size !== operations.length)
    throw refuse("/operations: an operation appears twice");
  if (mode === "real_read") {
    if (trials !== null) throw refuse("/trials: reads have none");
    if (samples.length === 0) throw refuse("/samples: nothing to read");
    if (scope.evidenceDigest === null) throw refuse("/evidenceDigest: nothing to compare with");
  } else {
    if (trials === null) throw refuse("/trials: missing");
    if (samples.length > 0 || scope.evidenceDigest !== null)
      throw refuse("/samples: trials have none");
    if (trials.disposable.length > 0 && (scope.accounts.length > 1 || scope.zones.length > 1))
      throw refuse("/trials/disposable: needs one account and at most one zone");
    // A production change needs an approval of its own each time, so no scope can cover one.
    if (scope.environment !== "development") throw refuse("/environment: not disposable");
    const planned = new Set(TRIAL_STEPS.flatMap((step) => trials.steps[step]));
    if ([...planned].some((id) => !operations.some((one) => one.id === id)))
      throw refuse("/trials: an operation is not in the scope");
    if (operations.some(({ id }) => !planned.has(id)))
      throw refuse("/operations: more than the trials need");
  }
  for (const { id } of operations) {
    const found = MANIFEST.list().find(({ descriptor }) => descriptor.id === id);
    // Other transports share one path, so the guard could not tell their operations apart.
    if (found !== undefined && found.descriptor.transport !== "rest")
      throw refuse("/operations: only REST can be certified");
  }
  const scopes = new Set([...scope.accounts, ...scope.zones]);
  const used = new Set<string>();
  for (const { operationId, target, limit } of samples) {
    used.add(operationId);
    if (!operations.some(({ id }) => id === operationId))
      throw refuse("/samples: an operation is not in the scope");
    if (!scopes.has(target.scope)) throw refuse("/samples: a target is outside the scope");
    const found = MANIFEST.list().find(({ descriptor }) => descriptor.id === operationId);
    if (found === undefined) throw refuse("/samples: an operation does not exist");
    const { risk, pagination } = found.descriptor;
    if (risk !== "READ") throw refuse("/samples: only reads can be sampled");
    if ((pagination.mode === "single") !== (limit === null))
      throw refuse("/samples: a limit belongs to lists");
  }
  if (mode === "real_read" && operations.some(({ id }) => !used.has(id)))
    throw refuse("/operations: more than the samples need");
  return scope;
}

/** The whole descriptor: path, permissions, risk, paging and the revision it was taken from. */
export const descriptorDigest = (id: string): Sha256 =>
  structuredDigest("cloudflare/certified-operation/v1", MANIFEST.get(id).descriptor);

export type Answers = Readonly<Record<string, Json>>;
/** What the independent source says. */
export interface Evidence {
  /** Who took it. It cannot be whoever built or runs the connector. */
  readonly by: string;
  /** How, in words: the dashboard, the provider's own client, an export. */
  readonly source: string;
  readonly takenAt: string;
  readonly answers: Answers;
}
export const evidenceDigest = (evidence: Evidence): Sha256 =>
  structuredDigest("cloudflare/independent-evidence/v1", evidence);
