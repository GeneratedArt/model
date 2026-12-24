import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type AuthorizationDecision,
  CursorSealer,
  type Outcome,
} from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import { CloudflareTransport } from "../../core/transport/index.ts";
import { ACCOUNT_TOOLS } from "../../inventory/accounts/index.ts";
import { ADVANCED_TOOLS } from "../../inventory/advanced/index.ts";
import type { InventoryHost, Tool } from "../../inventory/graph/index.ts";
import { NETWORK_TOOLS } from "../../inventory/network/index.ts";
import { STORAGE_TOOLS } from "../../inventory/storage/index.ts";
import { WORKER_TOOLS } from "../../inventory/workers/index.ts";
import type { Revisions } from "../../supervision/autonomy/gates.ts";
import { Bench, type BuildClient } from "../contracts/transport.ts";
import { connectorClock, findLeaks, type Json } from "../mock/index.ts";
import { pick } from "./pick.ts";
import type { Case, Result } from "./suite.ts";

type AnyTool = Tool;
const ALL = [
  ...ACCOUNT_TOOLS,
  ...WORKER_TOOLS,
  ...STORAGE_TOOLS,
  ...NETWORK_TOOLS,
  ...ADVANCED_TOOLS,
] as unknown as readonly AnyTool[];

/** The connector under test: its tools and the transport they go through. */
export interface Subject {
  readonly tools: ReadonlyMap<string, AnyTool>;
  readonly build: BuildClient;
}

export const CONNECTOR: Subject = {
  tools: new Map(ALL.map((tool) => [tool.name, tool])),
  build: (ports) => new CloudflareTransport(ports),
};

/** What the suite grants. A real policy would have another digest, so no real gate takes this. */
const POLICY = { grants: ["alpha", "alpha-main"], everythingElse: "refused", evidence: "mock" };

export function revisionsOf(subject: Subject): Revisions {
  const tools = [...subject.tools.values()]
    .map(({ name, description, operations, inputSchema, outputSchema }) => ({
      ...{ name, description, operations, inputSchema, outputSchema },
    }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  return {
    toolsDigest: structuredDigest("cloudflare/bench-tools/v1", tools),
    policyDigest: structuredDigest("cloudflare/bench-policy/v1", POLICY),
    adapterDigest: digestOfManifest(),
  };
}

const digestOfManifest = (): Sha256 =>
  structuredDigest(
    "cloudflare/bench-manifest/v1",
    MANIFEST.list().map(({ descriptor }) => descriptor),
  );

const ALLOWED: AuthorizationDecision = {
  allowed: true,
  reason: "fixture",
  policyRevision: "policy-1",
  grantRevision: "",
};

/** Tools over a mock of their own. */
export class Desk {
  readonly bench: Bench;
  readonly host: InventoryHost;

  constructor(subject: Subject, seed: number) {
    this.bench = new Bench(subject.build, { mock: { seed } });
    const { client, directory, mock } = this.bench;
    this.host = {
      client,
      directory,
      authorizer: {
        authorize: () => Promise.resolve({ ...ALLOWED, grantRevision: directory.revision }),
      },
      clock: connectorClock(mock),
      cursors: new CursorSealer(),
      operations: new Map(MANIFEST.list().map(({ descriptor }) => [descriptor.id, descriptor])),
    };
  }

  call(tool: AnyTool, input: unknown): Promise<Outcome<unknown>> {
    return tool.run(this.host, this.bench.context(), input);
  }
}

const MAX_PAGES = 200;

export interface RunLimits {
  readonly seed: number;
  /** A case that takes longer is `timed_out`, even if its answer is right. */
  readonly caseMs: number;
}

/** Runs one case on a mock that no other case has touched. */
export async function runCase(subject: Subject, one: Case, limits: RunLimits): Promise<Result> {
  const { id } = one;
  const tool = subject.tools.get(one.tool);
  if (tool === undefined) return { id, state: "skipped", reason: "no_such_tool" };
  const desk = new Desk(subject, limits.seed);
  const { mock, http } = desk.bench;
  if (one.fault !== null) mock.fault(one.fault);
  const outcomes: Outcome<unknown>[] = [];
  let input: Readonly<Record<string, Json>> = one.input;
  do {
    const outcome = await desk.call(tool, input);
    outcomes.push(outcome);
    if (outcome.status !== "ok" || outcome.nextCursor === null) break;
    input = { ...one.input, cursor: outcome.nextCursor };
  } while (outcomes.length < MAX_PAGES);
  const elapsedMs = mock.clock.now();
  if (elapsedMs > limits.caseMs) return { id, state: "timed_out", reason: "case_limit" };
  // A fault that never happened would make the case easier than it says.
  if (!desk.bench.sound()) return { id, state: "skipped", reason: "the_fixture_was_not_met" };
  const { requests, commits } = mock.recorder;
  const last = outcomes.at(-1);
  const found = one.as === "refusal" ? refusal(last, requests.length) : answerOf(outcomes, one);
  return {
    id,
    state: found === undefined ? "failed" : "answered",
    answer: found ?? { status: last?.status ?? null, code: last?.error?.code ?? null },
    cost: {
      requests: requests.length,
      pages: outcomes.length,
      faulted: requests.filter(({ fault }) => fault !== null).length,
      responseBytes: http.delivered.reduce((sum, bytes) => sum + bytes, 0),
      answerBytes: outcomes.reduce((sum, o) => sum + Buffer.byteLength(canonicalize(o.data)), 0),
      elapsedMs,
    },
    wrote: commits.length > 0 || requests.some(({ mutation }) => mutation),
    leaked: findLeaks(outcomes, "alpha"),
  };
}

const refusal = (outcome: Outcome<unknown> | undefined, requests: number): Json => ({
  status: outcome?.status ?? null,
  code: outcome?.error?.code ?? null,
  requests,
});

/** Nothing, unless every page came and every page has what was asked for. */
function answerOf(outcomes: readonly Outcome<unknown>[], one: Case): Json | undefined {
  if (outcomes.some(({ status }) => status !== "ok")) return undefined;
  if (outcomes.at(-1)?.nextCursor !== null) return undefined;
  const found = outcomes.map(({ data }) => pick(data, one.pick));
  const [first, ...more] = found;
  if (one.as === "value") return more.length === 0 ? first : undefined;
  const items: Json[] = [];
  for (const part of found) {
    if (!Array.isArray(part)) return undefined;
    items.push(...part);
  }
  if (one.as === "count") return items.length;
  return items.sort((a, b) => (canonicalize(a) < canonicalize(b) ? -1 : 1));
}
