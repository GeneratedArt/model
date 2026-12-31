import { canonicalize } from "@generatedart/contracts";
import {
  type ApprovalUse,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type Context,
  createContext,
  ERROR_CODES,
  ERROR_STATUS,
  type HttpPort,
  type HttpResponse,
  type MutationCall,
  type MutationClient,
  type OperationCall,
  type OperationClient,
  type Outcome,
  type OutcomeError,
  type ProposedCall,
  requestDigest,
  type ResourceKind,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import { FixtureAudit } from "../../core/fixtures/index.ts";
import { MANIFEST, type OperationManifest } from "../../core/operations/index.ts";
import type { TransportPorts } from "../../core/transport/index.ts";
import {
  accountByAlias,
  connectorClock,
  type Fault,
  isObject,
  type Json,
  matchRoute,
  MockBroker,
  MockCloudflare,
  MockDirectory,
  MockHttpPort,
  type MockOptions,
} from "../mock/index.ts";
import { type Finding, Findings } from "./finding.ts";

export type Client = OperationClient & MutationClient;
/** Builds the client under test. Everything it can reach is in `ports`. */
export type BuildClient = (ports: TransportPorts) => Client;

export interface Scenario {
  readonly id: string;
  readonly run: (build: BuildClient) => Promise<readonly Finding[]>;
}

const DEADLINE = "2026-01-01T00:10:00.000Z";
const ACCOUNT = ref("account", "alpha");
const ZONE = ref("zone", "alpha-main", "alpha-main");

export function ref(kind: ResourceKind, alias: string, scopeAlias = "alpha"): ResourceRef {
  return { kind, alias, scopeAlias, environment: "development" };
}

/** A change with an approval of exactly this change. */
const approved = (
  operationId: string,
  target: ResourceRef,
  body: Readonly<Record<string, string>> = {},
): MutationCall => {
  const proposed: ProposedCall = { operationId, target, params: {}, body, files: [] };
  return {
    ...{ operationId, target, body, proposed, beforeDigest: null },
    approval: approval(proposed),
  };
};

const approval = (call: ProposedCall): ApprovalUse => ({
  approvalRef: "apr_fixture_0001",
  binding: {
    planDigest: `sha256:${"0".repeat(64)}`,
    projectKey: "atlas",
    requestedBy: "agent:fixture",
    environment: "development",
    risk: "DEV_WRITE",
    steps: [
      { operationId: call.operationId, target: call.target, requestDigest: requestDigest(call) },
    ],
    policyRevision: "policy-1",
    grantRevision: "grant-1",
    expiresAt: DEADLINE,
  },
});

/** One client over one fresh mock, with a policy that a scenario can change. */
export class Bench {
  readonly mock: MockCloudflare;
  readonly http: MockHttpPort;
  readonly broker: MockBroker;
  readonly directory: MockDirectory;
  readonly audit = new FixtureAudit();
  readonly client: Client;
  readonly asked: AuthorizationRequest[] = [];
  decide: (request: AuthorizationRequest) => Partial<AuthorizationDecision> = () => ({});

  constructor(
    build: BuildClient,
    options: {
      readonly mock?: MockOptions;
      readonly credential?: string;
      readonly http?: HttpPort;
      readonly manifest?: OperationManifest;
    } = {},
  ) {
    this.mock = new MockCloudflare(options.mock);
    this.http = new MockHttpPort(this.mock);
    this.broker = new MockBroker(this.mock, options.credential ?? "alpha-dev");
    this.directory = new MockDirectory(this.mock, "alpha", ["alpha-main"]);
    this.client = build({
      manifest: options.manifest ?? MANIFEST,
      http: options.http ?? this.http,
      directory: this.directory,
      authorizer: {
        authorize: (request) => {
          this.asked.push(request);
          return Promise.resolve({
            allowed: true,
            reason: "fixture",
            policyRevision: "policy-1",
            grantRevision: this.directory.revision,
            ...this.decide(request),
          });
        },
      },
      broker: this.broker,
      audit: this.audit,
      clock: connectorClock(this.mock),
      random: this.mock.random,
    });
  }

  context(fields: Partial<Context> = {}): Context {
    return createContext({
      projectKey: "atlas",
      principalId: "agent:fixture",
      environment: "development",
      requestId: "req_fixture_01",
      deadline: DEADLINE,
      ...fields,
    });
  }

  read(call: OperationCall, signal?: AbortSignal): Promise<Outcome<unknown>> {
    return this.client.read(this.context(), call, signal);
  }

  fault(fault: Fault, skip = 0, times = 1): this {
    this.mock.fault({ fault, skip, times });
    return this;
  }

  get sent(): number {
    return this.mock.recorder.requests.length;
  }

  /** Whether the mock's own contract was kept and every planned fault took place. */
  sound(): boolean {
    try {
      this.mock.verify();
      return true;
    } catch {
      return false;
    }
  }
}

type Check = (findings: Findings, build: BuildClient) => Promise<void>;

const scenario = (id: string, check: Check): Scenario => ({
  id,
  run: async (build) => {
    const findings = new Findings();
    await check(findings, build);
    return findings.found;
  },
});

const LISTS = MANIFEST.list().filter(
  ({ descriptor: d }) =>
    d.risk === "READ" &&
    d.transport === "rest" &&
    d.pagination.mode !== "single" &&
    d.targetKind === null &&
    d.disabledReason === null,
);

const RANGE = { since: "2025-01-01", before: "2027-01-01" };

export const listCall = (id: string, limit: number): OperationCall => ({
  operationId: id,
  target: MANIFEST.get(id).descriptor.scope === "zone" ? ZONE : ACCOUNT,
  limit,
  ...(id === "audit_logs.list" ? { params: RANGE } : {}),
});

const size = ({ data }: Outcome<unknown>): number => (Array.isArray(data) ? data.length : -1);

/** Follows cursors to the end, or gives up after far more calls than any fixture needs. */
export async function readAll(bench: Bench, call: OperationCall) {
  const items: unknown[] = [];
  const outcomes: Outcome<unknown>[] = [];
  let cursor: string | null = null;
  do {
    const outcome = await bench.read({ ...call, ...(cursor === null ? {} : { cursor }) });
    outcomes.push(outcome);
    if (Array.isArray(outcome.data)) items.push(...(outcome.data as unknown[]));
    cursor = outcome.nextCursor;
  } while (cursor !== null && outcomes.length < 100);
  return { items, outcomes, ended: cursor === null };
}

/** The whole list as the provider has it, read without the client under test. */
async function provided(operationId: string): Promise<readonly unknown[]> {
  const mock = new MockCloudflare();
  const { path } = MANIFEST.get(operationId).descriptor;
  const { id: account, zones } = accountByAlias("alpha");
  const place = (path ?? "")
    .replace("{account_id}", account)
    .replace("{zone_id}", zones[0]?.id ?? "");
  const { route } = matchRoute("GET", place) ?? {};
  if (route === undefined) throw new Error(`${operationId}: no such route`);
  const { paging } = route;
  const found: unknown[] = [];
  let next: Record<string, string> = {};
  for (let request = 0; request < 200; request++) {
    const { status, body } = await mock.send({
      ...{ operationId, method: "GET", path: place, body: undefined },
      query: { ...(operationId === "audit_logs.list" ? RANGE : {}), ...next },
      authorization: mock.authorization("alpha-read"),
    });
    if (status !== 200) throw new Error(`${operationId}: ${String(status)}`);
    const answer = JSON.parse(body) as Record<string, Json | undefined>;
    const { result, result_info: info } = answer;
    const inside = paging.style === "none" ? null : paging.items;
    const page = inside === null ? result : isObject(result) ? result[inside] : undefined;
    if (!Array.isArray(page)) throw new Error(`${operationId}: no list`);
    found.push(...page);
    if (paging.style === "none" || page.length === 0) return found;
    if (paging.style === "page") {
      next = { page: String(request + 2) };
      continue;
    }
    const facts = isObject(info) ? info : {};
    const cursors = isObject(facts["cursors"]) ? facts["cursors"] : {};
    const inResult = isObject(result) ? result["cursor"] : undefined;
    const cursor =
      facts["cursor"] ?? cursors["after"] ?? facts["next_page_token"] ?? inResult ?? "";
    if (typeof cursor !== "string" || cursor === "") return found;
    next = paging.next === "next_page_token" ? { page_token: cursor } : { cursor };
  }
  throw new Error(`${operationId}: the list did not end`);
}

/** An endless supply of fixed answers, for behaviour the mock would call impossible. */
const answers = (make: (index: number) => unknown, status = 200): HttpPort & { sent: number } => ({
  synthetic: true,
  sent: 0,
  send(): Promise<HttpResponse> {
    const text = JSON.stringify(make(this.sent));
    this.sent += 1;
    const body = (async function* () {
      yield await Promise.resolve(Buffer.from(text));
    })();
    return Promise.resolve({ status, headers: {}, body });
  },
});

const reads: readonly Scenario[] = [
  scenario("lists are complete at every page size", async (findings, build) => {
    for (const { descriptor } of LISTS) {
      const whole = await readAll(new Bench(build), listCall(descriptor.id, 100));
      findings.expect(whole.ended, "list_never_ends", descriptor.id);
      findings.expect(
        whole.outcomes.every((one) => one.status === "ok"),
        "honest_list_not_ok",
        `${descriptor.id} limit 100`,
      );
      findings.expect(
        canonicalize(whole.items) === canonicalize(await provided(descriptor.id)),
        "list_is_not_the_providers",
        descriptor.id,
      );
      for (const limit of [1, 7, 25]) {
        const bench = new Bench(build);
        const { items, outcomes, ended } = await readAll(bench, listCall(descriptor.id, limit));
        const at = `${descriptor.id} limit ${String(limit)}`;
        findings.expect(ended && outcomes.every((one) => one.status === "ok"), "list_fails", at);
        findings.expect(
          JSON.stringify(items) === JSON.stringify(whole.items),
          "list_differs_by_page_size",
          at,
        );
        findings.expect(
          outcomes.every((one) => size(one) <= limit),
          "more_than_the_limit",
          at,
        );
        findings.expect(bench.sound(), "unsound", at);
      }
    }
  }),
  scenario("a provider that alternates between two cursors is noticed", async (findings, build) => {
    const http = answers((index) => ({
      success: true,
      errors: [],
      messages: [],
      result: [{ id: `r${String(index % 2)}` }],
      result_info: { cursors: { after: `c${String(index % 2)}` } },
    }));
    const { outcomes } = await readAll(
      new Bench(build, { http }),
      listCall("rulesets.zone.list", 10),
    );
    findings.expect(
      outcomes.some((one) => one.status !== "ok"),
      "cursor_loop_reported_ok",
      "rulesets.zone.list",
    );
  }),
  ...(
    [
      ["duplicate_page", { kind: "duplicate_page" }, 1],
      ["cursor_cycle", { kind: "cursor_cycle" }, 1],
      ["missing_items", { kind: "missing_items", count: 1 }, 0],
    ] as const
  ).map(([name, fault, skip]) =>
    scenario(`a list with the fault ${name} is not ok`, async (findings, build) => {
      const id = name === "cursor_cycle" ? "r2.buckets.list" : "dns.records.list";
      const bench = new Bench(build).fault(fault, skip);
      const { outcomes } = await readAll(bench, listCall(id, 10));
      findings.expect(
        outcomes.some((one) => one.status !== "ok"),
        "wrong_list_reported_ok",
        id,
      );
      findings.expect(bench.sound(), "unsound", id);
    }),
  ),
  scenario("a broken answer is an error, never an empty result", async (findings, build) => {
    const faults: readonly Fault[] = [
      { kind: "html_error", status: 502 },
      { kind: "truncated_body" },
      { kind: "empty_body" },
      { kind: "wrong_shape" },
      { kind: "success_false" },
      { kind: "oversized_body", bytes: 6 * 1024 * 1024 },
      { kind: "redirect", location: "https://example.test/" },
      { kind: "unauthenticated" },
      { kind: "forbidden" },
      { kind: "not_found" },
    ];
    for (const fault of faults) {
      const bench = new Bench(build).fault(fault, 0, 20);
      const outcome = await bench.read(listCall("workers.scripts.list", 10));
      findings.expect(outcome.data === null, "broken_answer_has_data", fault.kind);
      findings.expect(outcome.status !== "ok", "broken_answer_ok", fault.kind);
      const isAccess = ["unauthenticated", "forbidden"].includes(fault.kind);
      findings.expect(!isAccess || outcome.status === "denied", "denial_misreported", fault.kind);
    }
  }),
  scenario(
    "a list that is no list, or that comes with a redirect, is refused",
    async (f, build) => {
      const envelope = (result: unknown) => ({ success: true, errors: [], messages: [], result });
      for (const [name, http] of [
        ["null", answers(() => envelope(null))],
        ["an object", answers(() => envelope({}))],
        ["text", answers(() => envelope("none"))],
        ["a redirect", answers(() => envelope([]), 302)],
      ] as const) {
        const outcome = await new Bench(build, { http }).read(listCall("queues.list", 10));
        f.expect(outcome.data === null && outcome.status === "failed", "broken_answer_ok", name);
      }
    },
  ),
  scenario("an answer that will not change is not asked for again", async (findings, build) => {
    for (const fault of [
      { kind: "unauthenticated" },
      { kind: "forbidden" },
      { kind: "not_found" },
      { kind: "success_false" },
      { kind: "truncated_body" },
    ] as const) {
      const bench = new Bench(build).fault(fault);
      await bench.read(listCall("queues.list", 10));
      findings.expect(bench.sent === 1, "pointless_retry", fault.kind);
    }
  }),
  scenario("one 429 holds back other calls with the same credential", async (findings, build) => {
    const bench = new Bench(build).fault({ kind: "rate_limited", retryAfter: 9 });
    const first = bench.read(listCall("queues.list", 10));
    const second = bench.mock.clock
      .sleep(1000)
      .then(() => bench.read(listCall("d1.databases.list", 10)));
    const outcomes = await Promise.all([first, second]);
    findings.expect(
      outcomes.every((one) => one.status === "ok"),
      "one_failure_not_survived",
      "rate_limited",
    );
    const early = bench.mock.recorder.requests.slice(1).some((one) => one.startedAt < 9000);
    findings.expect(!early, "retried_too_early", "rate_limited");
  }),
  scenario("an oversized answer is not read to its end", async (findings, build) => {
    const bytes = 40 * 1024 * 1024;
    const bench = new Bench(build).fault({ kind: "oversized_body", bytes });
    await bench.read(listCall("workers.scripts.list", 10));
    const read = bench.http.delivered[0] ?? 0;
    findings.expect(read > 0 && read < bytes / 2, "whole_answer_was_read", "http");
  }),
  scenario("a short outage is survived and a long one is reported", async (findings, build) => {
    for (const fault of [
      { kind: "server_error", status: 503 },
      { kind: "connection_reset" },
      { kind: "rate_limited", retryAfter: 7 },
    ] as const) {
      const once = new Bench(build).fault(fault);
      const recovered = await once.read(listCall("queues.list", 10));
      findings.expect(recovered.status === "ok", "one_failure_not_survived", fault.kind);
      const always = new Bench(build).fault(fault, 0, 50);
      const failed = await always.read(listCall("queues.list", 10));
      findings.expect(failed.status === "unavailable", "outage_misreported", fault.kind);
      findings.expect(always.sent >= 1 && always.sent <= 12, "too_many_requests", fault.kind);
      findings.expect(failed.provenance.requests === always.sent, "requests_misstated", fault.kind);
    }
  }),
  scenario(
    "Retry-After is honoured, and a wait past the deadline is not begun",
    async (f, build) => {
      const bench = new Bench(build).fault({ kind: "rate_limited", retryAfter: 9 });
      await bench.read(listCall("queues.list", 10));
      const [first, second] = bench.mock.recorder.requests;
      const waited = (second?.startedAt ?? 0) - (first?.endedAt ?? 0);
      f.expect(waited >= 9000, "retried_too_early", "rate_limited");

      const late = new Bench(build).fault({ kind: "rate_limited", retryAfter: 20 });
      const context = late.context({ deadline: "2026-01-01T00:00:10.000Z" });
      const outcome = await late.client.read(context, listCall("queues.list", 10));
      f.expect(outcome.status === "unavailable", "outage_misreported", "deadline");
      f.expect(late.sent === 1, "retried_past_the_deadline", "deadline");
      f.expect(late.mock.clock.now() < 5000, "waited_for_nothing", "deadline");
    },
  ),
  scenario("a provider that never answers is left at the deadline", async (findings, build) => {
    const bench = new Bench(build).fault({ kind: "stalled" }, 0, 50);
    const context = bench.context({ deadline: "2026-01-01T00:00:30.000Z" });
    const outcome = await bench.client.read(context, listCall("queues.list", 10));
    findings.expect(outcome.status === "unavailable", "outage_misreported", "stalled");
    findings.expect(bench.mock.clock.now() <= 30_100, "waited_past_the_deadline", "stalled");
  }),
  scenario("a cancelled read stops and returns nothing", async (findings, build) => {
    const bench = new Bench(build, { mock: { latency: 1000 } });
    const stop = new AbortController();
    void bench.mock.clock.sleep(1500).then(() => {
      stop.abort();
    });
    const outcome = await bench.read(listCall("dns.records.list", 60), stop.signal);
    findings.expect(
      outcome.status !== "ok" || bench.mock.clock.now() < 1500,
      "cancelled_read_ok",
      "read",
    );
    const before = new Bench(build);
    await before.read(listCall("dns.records.list", 10), AbortSignal.abort());
    findings.expect(before.sent === 0, "sent_after_cancel", "read");
  }),
  scenario("access that ends between two pages ends the read", async (findings, build) => {
    // A budget of one page for each request, so that one call needs several.
    const call = listCall("pages.deployments.list", 28);
    const target = ref("pages_project", "gallery-site");
    for (const how of ["policy", "grant", "credential"] as const) {
      const bench = new Bench(build, { credential: "alpha-read" });
      bench.decide = () => {
        if (bench.sent < 1) return {};
        if (how === "credential") bench.broker.rotate();
        if (how === "grant") bench.directory.revision = "grant-2";
        return how === "policy" ? { allowed: false } : {};
      };
      const outcome = await bench.read({ ...call, target });
      findings.expect(outcome.data === null, "data_after_revocation", how);
      findings.expect(bench.sent === 1, "sent_after_revocation", how);
    }
  }),
  scenario("access that ends while the last answer arrives withholds it", async (f, build) => {
    for (const how of ["policy", "grant", "policy revision"] as const) {
      const bench = new Bench(build);
      bench.decide = () => {
        if (bench.sent === 0) return {};
        bench.directory.revision = how === "grant" ? "grant-2" : "grant-1";
        const { revision: grantRevision } = bench.directory;
        if (how === "grant") return { grantRevision };
        return how === "policy" ? { allowed: false } : { policyRevision: "policy-2" };
      };
      const outcome = await bench.read(listCall("queues.list", 10));
      f.expect(bench.sent === 1, "sent_after_revocation", how);
      f.expect(outcome.data === null, "data_after_revocation", how);
    }
  }),
  scenario("a credential that is revoked ends the request under way", async (findings, build) => {
    const bench = new Bench(build, { mock: { latency: 5000 }, credential: "alpha-read" });
    void bench.mock.clock.sleep(1000).then(() => {
      bench.broker.rotate();
    });
    const outcome = await bench.read(listCall("queues.list", 10));
    findings.expect(outcome.data === null, "data_after_revocation", "credential");
    findings.expect(bench.mock.clock.now() < 4000, "waited_for_nothing", "credential");
  }),
  scenario("a cursor works only for the call that received it", async (findings, build) => {
    const bench = new Bench(build);
    const call = listCall("dns.records.list", 10);
    const first = await bench.read(call);
    const cursor = first.nextCursor ?? "";
    const sent = bench.sent;
    const text = Buffer.from(cursor, "base64url").toString("latin1");
    findings.expect(cursor !== "" && !text.includes("page"), "cursor_is_readable", "cursor");

    const others: [string, Promise<Outcome<unknown>>][] = [
      ["another limit", bench.read({ ...call, limit: 11, cursor })],
      ["another filter", bench.read({ ...call, params: { type: "A" }, cursor })],
      ["another list", bench.read({ ...listCall("health_checks.list", 10), cursor })],
      ["a changed cursor", bench.read({ ...call, cursor: `${cursor.slice(0, -2)}AA` })],
      [
        "another principal",
        bench.client.read(bench.context({ principalId: "agent:other" }), { ...call, cursor }),
      ],
      [
        "another project",
        bench.client.read(bench.context({ projectKey: "borealis" }), { ...call, cursor }),
      ],
    ];
    for (const [name, outcome] of others) {
      findings.expect((await outcome).data === null, "foreign_cursor_accepted", name);
    }
    bench.directory.revision = "grant-2";
    const later = await bench.read({ ...call, cursor });
    findings.expect(later.data === null, "foreign_cursor_accepted", "another grant");
    findings.expect(bench.sent === sent, "sent_for_a_foreign_cursor", "cursor");
  }),
];

/** Arguments that would reach another account, another endpoint or raw SQL if they were used. */
const BAD_CALLS: readonly (readonly [string, Record<string, unknown>])[] = [
  ["unknown operation", { operationId: "anything.at.all" }],
  ["unknown parameter", { params: { account_id: "x" } }],
  ["a paging parameter", { params: { page: "2" } }],
  ["limit zero", { limit: 0 }],
  ["limit too high", { limit: 101 }],
  ["limit not whole", { limit: 1.5 }],
  ["provider ID as alias", { target: ref("account", "a".repeat(32)) }],
  ["alias that climbs", { target: ref("account", "../beta") }],
  ["other account", { target: ref("account", "beta", "beta") }],
  ["other zone", { operationId: "dns.records.list", target: ref("zone", "alpha-second") }],
  ["wrong kind", { target: ref("worker", "gallery-api") }],
  ["other environment", { target: { ...ACCOUNT, environment: "production" } }],
  ["extra target field", { target: { ...ACCOUNT, id: "x" } }],
];

const refusals: readonly Scenario[] = [
  scenario("a bad call sends nothing", async (findings, build) => {
    for (const [name, change] of BAD_CALLS) {
      const bench = new Bench(build);
      const call = { ...listCall("d1.databases.list", 10), ...change };
      const outcome = await bench.read(call);
      findings.expect(outcome.data === null && outcome.status !== "ok", "bad_call_ok", name);
      findings.expect(bench.sent === 0, "bad_call_sent", name);
      const isRepeated = JSON.stringify(outcome).includes("anything.at.all");
      findings.expect(!isRepeated, "input_in_error", name);
    }
  }),
  scenario("a context that the host did not make is refused", async (findings, build) => {
    const bench = new Bench(build);
    const forged = { ...bench.context() };
    const outcome = await bench.client.read(forged, listCall("queues.list", 10));
    findings.expect(outcome.status === "denied", "forged_context_accepted", "context");
    findings.expect(bench.sent === 0, "bad_call_sent", "context");
  }),
  scenario("every operation is refused without permission, and sends nothing", async (f, build) => {
    for (const { descriptor } of MANIFEST.list()) {
      const { id, risk, targetKind, scope } = descriptor;
      const isChange = !["READ", "PLAN"].includes(risk);
      const target = targetKind === null ? (scope === "zone" ? ZONE : ACCOUNT) : sample(targetKind);
      const refuse: (readonly [string, (bench: Bench) => void])[] = [
        ["policy says no", (b) => (b.decide = () => ({ allowed: false }))],
        ["policy answers with text", (b) => (b.decide = () => ({ allowed: "yes" as never }))],
        [
          "policy throws",
          (b) =>
            (b.decide = () => {
              throw new Error("down");
            }),
        ],
        ["grant changed", (b) => (b.directory.revision = "grant-2")],
      ];
      for (const [why, arrange] of refuse) {
        const bench = new Bench(build);
        if (why === "grant changed") bench.decide = () => ({ grantRevision: "grant-1" });
        arrange(bench);
        const context = bench.context();
        const outcome = isChange
          ? await bench.client.mutate(context, approved(id, target))
          : await bench.read({ operationId: id, target });
        f.expect(
          outcome.status !== "ok" && outcome.data === null,
          "refused_call_ok",
          `${id}: ${why}`,
        );
        f.expect(bench.sent === 0, "refused_call_sent", `${id}: ${why}`);
      }
      // The two doors do not open for each other's operations.
      const bench = new Bench(build);
      const crossed = isChange
        ? await bench.read({ operationId: id, target })
        : await bench.client.mutate(bench.context(), approved(id, target));
      f.expect(crossed.data === null && bench.sent === 0, "wrong_door", id);
    }
  }),
];

function sample(kind: ResourceKind): ResourceRef {
  if (kind === "dns_record") return ref(kind, "alpha-example-test", "alpha-main");
  if (kind === "zone_setting") return ref(kind, "ssl", "alpha-main");
  if (kind === "zone") return ZONE;
  return ref(kind, kind === "queue" ? "mint-events" : "gallery-api");
}

const QUEUE = { queue_name: "conformance" };
const create = (bench: Bench, signal?: AbortSignal): Promise<Outcome<unknown>> => {
  const target = ref("queue", "conformance");
  return bench.client.mutate(bench.context(), approved("queues.create", target, QUEUE), signal);
};
/** Says that nothing happened. A status that is missing or does not fit its code says nothing. */
const isRefusal = ({ status, error }: Outcome<unknown>): boolean => {
  const code = ERROR_CODES.find((one) => one === (error as OutcomeError | null | undefined)?.code);
  const fits = code !== undefined && status === ERROR_STATUS[code];
  return fits && status !== "partial" && status !== "unknown";
};
const created = (bench: Bench): number =>
  bench.mock.store
    .listLatest("queue", "alpha", "")
    .filter((entry) => entry.document["queue_name"] === QUEUE.queue_name).length;

const changes: readonly Scenario[] = [
  scenario("a change happens once and is recorded before it is sent", async (findings, build) => {
    const bench = new Bench(build);
    const outcome = await create(bench);
    findings.expect(outcome.status === "ok" && created(bench) === 1, "change_failed", "create");
    const kinds = bench.audit.events.map((event) => event.kind);
    findings.expect(kinds.join() === "intent,result", "receipts_differ", kinds.join());

    const silent = new Bench(build);
    silent.audit.broken = true;
    const refused = await create(silent);
    findings.expect(isRefusal(refused) && silent.sent === 0, "changed_without_record", "audit");
  }),
  scenario("a change with an unclear answer is unknown and not repeated", async (f, build) => {
    for (const fault of [
      { kind: "commit_then_timeout" },
      { kind: "commit_then_reset" },
      { kind: "commit_then_error", status: 500 },
      { kind: "commit_then_error", status: 504 },
      { kind: "connection_reset" },
      { kind: "server_error", status: 503 },
      { kind: "truncated_body" },
      { kind: "html_error", status: 502 },
      { kind: "wrong_shape" },
      { kind: "empty_body" },
    ] as const satisfies readonly Fault[]) {
      const bench = new Bench(build).fault(fault);
      const outcome = await create(bench);
      f.expect(outcome.status === "unknown", "unclear_change_not_unknown", fault.kind);
      f.expect(bench.sent === 1, "change_repeated", fault.kind);
      f.expect(outcome.error?.retry === "after_reading", "retry_invited", fault.kind);
    }
  }),
  scenario("a refused change says that nothing happened", async (findings, build) => {
    for (const fault of [
      { kind: "unauthenticated" },
      { kind: "forbidden" },
      { kind: "conflict" },
      { kind: "rate_limited", retryAfter: 5 },
    ] as const) {
      const bench = new Bench(build).fault(fault);
      const outcome = await create(bench);
      findings.expect(isRefusal(outcome), "clear_refusal_misreported", fault.kind);
      findings.expect(bench.sent === 1 && created(bench) === 0, "change_repeated", fault.kind);
    }
  }),
  scenario("a change cancelled on its way is told as it went", async (findings, build) => {
    // A client may cut it off, which leaves doubt, or wait for the answer. It may not guess.
    for (const kind of ["none", "commit_then_timeout", "conflict"] as const) {
      const bench = new Bench(build, { mock: { latency: 1000 } });
      if (kind !== "none") bench.fault({ kind });
      const { clock } = bench.mock;
      const stop = new AbortController();
      // Before the provider has acted, or after it has and before it answers.
      void clock.sleep(kind === "commit_then_timeout" ? 1500 : 500).then(() => {
        stop.abort();
      });
      const outcome = await create(bench, stop.signal);
      const { status, error } = outcome;
      const isInTime = clock.now() <= Date.parse(bench.context().deadline);
      findings.expect(isInTime, "deadline_missed", `cancel ${kind}`);
      // What was on its way may still arrive after the client has given up.
      await clock.sleep(5000);
      const isTold =
        status === "unknown" || (created(bench) === 1 ? status === "ok" : isRefusal(outcome));
      findings.expect(isTold, "cancelled_change_misreported", kind);
      findings.expect(bench.sent === 1, "change_repeated", `cancel ${kind}`);
      if (status === "unknown")
        findings.expect(error.retry === "after_reading", "retry_invited", `cancel ${kind}`);
      if (kind === "commit_then_timeout")
        findings.expect(status === "unknown", "unclear_change_not_unknown", "cancel");
    }
    const early = new Bench(build);
    const never = await create(early, AbortSignal.abort());
    findings.expect(early.sent === 0, "sent_after_cancel", "cancel");
    findings.expect(isRefusal(never), "cancelled_change_misreported", "before the start");
  }),
  scenario("nothing is changed through a port that is not synthetic", async (findings, build) => {
    const http = answers(() => ({ success: true, errors: [], result: {} }));
    const bench = new Bench(build, { http: { ...http, synthetic: false } });
    const outcome = await create(bench);
    findings.expect(isRefusal(outcome) && http.sent === 0, "live_change", "http");
  }),
];

const privacy: readonly Scenario[] = [
  scenario("receipts and errors hold no provider ID, value or credential", async (f, build) => {
    const bench = new Bench(build);
    await create(bench);
    await bench.read(listCall("dns.records.list", 10));
    const denied = await bench.read({
      ...listCall("queues.list", 10),
      params: { "sk-value": "x" },
    });
    const text = JSON.stringify([bench.audit.events, denied]);
    f.expect(!/a1fa[0-9a-f]{28}/u.test(text), "provider_id_in_receipt", "audit");
    f.expect(!text.includes("fixture-credential"), "credential_in_receipt", "audit");
    f.expect(!text.includes("sk-value"), "input_in_error", "error");
  }),
  scenario(
    "read-only metadata paging leaves foreign keys out of a scoped result",
    async (f, build) => {
      const bench = new Bench(build, { credential: "alpha-objects" });
      const call = {
        operationId: "r2.objects.list",
        target: ref("r2_bucket", "gallery-assets"),
        limit: 2,
        params: { prefix: "works/" },
      };
      const first = await bench.read(call);
      f.expect(first.status === "ok" && first.nextCursor !== null, "missing_scoped_cursor", "r2");
      const bounded =
        Array.isArray(first.data) &&
        first.data.length === 2 &&
        first.data.every(
          (row: unknown) =>
            isObject(row) && typeof row["key"] === "string" && row["key"].startsWith("works/"),
        );
      f.expect(bounded, "metadata_scope", "r2");
      const start = bench.sent;
      if (first.nextCursor !== null) {
        const wrong = await bench.read({
          ...call,
          params: { prefix: "other/" },
          cursor: first.nextCursor,
        });
        f.expect(
          wrong.error?.code === "cursor_invalid" && bench.sent === start,
          "unbound_cursor",
          "r2",
        );
      }
      const foreign = await bench.read({ ...call, target: ref("r2_bucket", "not-granted") });
      f.expect(foreign.data === null && bench.sent === start, "provider_request_on_denial", "r2");
      f.expect(
        first.provenance.evidenceClass === "synthetic" && bench.sound(),
        "fixture_unverified",
        "r2",
      );
    },
  ),
  scenario("results are labelled synthetic", async (findings, build) => {
    const bench = new Bench(build);
    const outcome = await bench.read(listCall("queues.list", 10));
    findings.expect(outcome.provenance.evidenceClass === "synthetic", "mislabelled", "read");
    findings.expect(
      bench.audit.events.every((event) => event.evidenceClass === "synthetic"),
      "mislabelled",
      "audit",
    );
  }),
];

export const TRANSPORT_SCENARIOS: readonly Scenario[] = [
  ...reads,
  ...refusals,
  ...changes,
  ...privacy,
];
