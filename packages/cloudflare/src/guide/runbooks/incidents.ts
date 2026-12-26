import { CREDENTIAL_CANARY } from "../../core/fixtures/index.ts";
import { ConnectorError, type Outcome, type ResourceRef } from "../../core/contracts/index.ts";
import { CloudflareTransport } from "../../core/transport/index.ts";
import { Bench } from "../../qualification/contracts/index.ts";
import { findLeaks, type MockCloudflare } from "../../qualification/mock/index.ts";
import {
  DRILLS,
  RecoveryBench,
  RETIRE,
  sendRaw,
  truthOf,
} from "../../qualification/recovery/index.ts";
import { checkInstructions } from "./instructions.ts";

export interface Check {
  readonly what: string;
  readonly holds: boolean;
}
export interface Played {
  /** What an operator would have in front of them. */
  readonly evidence: Readonly<Record<string, string | number | boolean | null>>;
  readonly checks: readonly Check[];
  readonly requests: number;
  /** Changes that took effect at the synthetic provider. */
  readonly changes: number;
  /** The operations that reached it, in order and each once. */
  readonly operations: readonly string[];
}
export interface Incident {
  readonly id: string;
  readonly title: string;
  readonly question: string;
  readonly choices: Readonly<Record<"a" | "b" | "c", string>>;
  readonly right: "a" | "b" | "c";
  readonly why: string;
  /** File and heading of the instructions for it. */
  readonly runbook: string;
  play(): Promise<Played>;
}

const ACCOUNT: ResourceRef = {
  ...{ kind: "account", alias: "alpha", scopeAlias: "alpha", environment: "development" },
};
const ZONE: ResourceRef = {
  ...{ kind: "zone", alias: "alpha-main", scopeAlias: "alpha-main", environment: "development" },
};
const drill = (kind: string) => {
  const found = DRILLS.find((one) => one.kind.kind === kind);
  if (found === undefined) throw new Error("no such drill");
  return found;
};
const TOKEN = "alpha-read";
const reader = (): Bench =>
  new Bench((ports) => new CloudflareTransport(ports), { credential: TOKEN });
const seen = ({ status, error, provenance }: Outcome<unknown>) => ({
  ...{ status, code: error?.code ?? null, retry: error?.retry ?? null },
  requests: provenance.requests,
});
/** What the synthetic provider itself counted, whatever the connector says. */
const seenBy = ({ mock: { recorder } }: { readonly mock: MockCloudflare }) => ({
  requests: recorder.requests.length,
  changes: recorder.commits.length,
  operations: [
    ...new Set(
      recorder.requests.flatMap(({ operation }) =>
        // The synthetic provider names this one after its method.
        operation === "dns.records.patch" ? "dns.records.update" : (operation ?? []),
      ),
    ),
  ],
});
const refusal = async (work: Promise<unknown>): Promise<string | null> =>
  work.then(
    () => null,
    (error: unknown) => (error instanceof ConnectorError ? error.code : "error"),
  );

/** Incidents to practise with. Everything happens at the synthetic provider, in virtual time. */
export const INCIDENTS: readonly Incident[] = [
  {
    ...{ id: "expired-credential", title: "Every read fails since this morning" },
    question: "All tools of one project answer `unauthorized`. What do you do?",
    choices: {
      a: "Repeat the calls until one works",
      b: "Ask the owner to put the next generation in the vault, then verify and activate it",
      c: "Use the token of another project for now",
    },
    ...{ right: "b", runbook: "access.md#rotate-a-credential" },
    why: "The provider refuses the token. Repeating changes nothing, and tokens never cross projects.",
    play: async () => {
      const bench = reader();
      const call = { operationId: "zones.list", target: ACCOUNT, limit: 5 };
      const before = await bench.read(call);
      bench.mock.revoke(TOKEN, 1);
      const during = await bench.read(call);
      const sentDuring = bench.sent;
      bench.broker.rotate();
      const after = await bench.read(call);
      return {
        evidence: { before: before.status, ...seen(during), after: after.status },
        checks: [
          { what: "it worked before", holds: before.status === "ok" },
          { what: "the refusal is named", holds: during.error?.code === "unauthorized" },
          { what: "the connector did not repeat it", holds: sentDuring === 2 },
          { what: "the next generation works", holds: after.status === "ok" },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "revoked-scope", title: "A grant is withdrawn in the middle of a change" },
    question: "Step 1 of 3 is done. The grant was withdrawn before step 2. What do you do?",
    choices: {
      a: "Give the grant back so that the change can finish",
      b: "Finish steps 2 and 3 by hand",
      c: "Leave it stopped, find out why it was withdrawn, and then decide about the way back",
    },
    ...{ right: "c", runbook: "changes.md#a-change-stopped-halfway" },
    why: "Whoever withdrew the grant had a reason. The rest does not happen by itself.",
    play: async () => {
      const bench = new RecoveryBench();
      const stored = await bench.plan(drill("drill.storage"));
      bench.onStep = (step) => {
        if (step === 1) bench.approvals.grantRevision = bench.directory.revision = "grant-2";
      };
      const receipt = await bench.run(stored);
      return {
        evidence: {
          ...{ status: receipt.status, reason: receipt.reason },
          steps: receipt.steps.map(({ state }) => state).join(", "),
        },
        checks: [
          { what: "one change was sent", holds: bench.sent.length === 1 },
          { what: "it says what is needed", holds: receipt.status === "recovery_required" },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "partial-state", title: "A change stops after its first step" },
    question: "The provider refused step 2. Step 1 is in place. What do you do?",
    choices: {
      a: "Make a recovery plan, have it approved and carry it out",
      b: "Carry out the same plan again",
      c: "Delete everything that has the name of the change",
    },
    ...{ right: "a", runbook: "changes.md#a-change-stopped-halfway" },
    why: "A plan runs once. The way back is a plan of its own, with an approval of its own.",
    play: async () => {
      const bench = new RecoveryBench();
      const before = truthOf(bench.mock);
      const one = drill("drill.storage");
      const stored = await bench.plan(one);
      const second = one.steps[1]?.operation ?? "";
      bench.mock.fault({ operation: second, fault: { kind: "forbidden" } });
      const receipt = await bench.run(stored);
      const again = await refusal(bench.run(stored));
      const recovery = await bench.run(await bench.recovery(stored.ref));
      return {
        evidence: { status: receipt.status, again, recovery: recovery.status },
        checks: [
          { what: "it stopped halfway", holds: receipt.status === "recovery_required" },
          { what: "the same plan is refused", holds: again !== null },
          { what: "the way back worked", holds: recovery.status === "succeeded" },
          { what: "the provider is as before", holds: truthOf(bench.mock) === before },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "rollback-unavailable", title: "A queue was deleted by mistake" },
    question: "The plan succeeded and nobody can undo it. What do you do?",
    choices: {
      a: "Roll the Worker back",
      b: "Tell the owner what is lost, and make a new plan for an empty queue if one is needed",
      c: "Try the recovery again until it is accepted",
    },
    ...{ right: "b", runbook: "changes.md#nothing-to-go-back-to" },
    why: "The messages are gone. Rolling code back never brings stored data back.",
    play: async () => {
      const bench = new RecoveryBench();
      const stored = await bench.plan(RETIRE);
      const receipt = await bench.run(stored);
      const sent = bench.sent.length;
      const back = await refusal(bench.recovery(stored.ref));
      return {
        evidence: { status: receipt.status, recoverability: "irreversible", recovery: back },
        checks: [
          { what: "the plan said so beforehand", holds: stored.plan.risk === "DESTRUCTIVE" },
          { what: "a recovery plan is refused", holds: back !== null },
          { what: "nothing else was sent", holds: bench.sent.length === sent },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "leaked-log", title: "A log line holds something that looks like a credential" },
    question: "The scan of an exported log finds a marker. What do you do first?",
    choices: {
      a: "Delete the line and go on",
      b: "Paste the line into the incident so that others can judge it",
      c: "Treat the credential as known to others: have it revoked, then find out how it got there",
    },
    ...{ right: "c", runbook: "access.md#a-credential-was-seen" },
    why: "A deleted line does not make a secret unknown again, and a copy makes it worse.",
    play: async () => {
      const bench = reader();
      const call = { operationId: "zones.list", target: ACCOUNT, limit: 5 };
      await bench.read(call);
      const receipts = JSON.stringify(bench.audit.events);
      // Built here, and printed nowhere.
      const line = `level=debug header=${bench.mock.authorization(TOKEN)}`;
      bench.mock.revoke(TOKEN, 1);
      const after = await bench.read(call);
      return {
        evidence: { found: findLeaks(line, "alpha").join(", "), afterRevoking: after.status },
        checks: [
          { what: "the scan finds it", holds: findLeaks(line, "alpha").length > 0 },
          { what: "the scan does not repeat it", holds: !findLeaks(line, "alpha").includes(line) },
          { what: "the connector's receipts are clean", holds: !receipts.includes("Bearer") },
          { what: "no marker is in them", holds: !receipts.includes(CREDENTIAL_CANARY) },
          { what: "the token no longer works", holds: after.error?.code === "unauthorized" },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "stale-instructions", title: "The instructions name something that is not there" },
    question: "A runbook tells you to use an operation that the connector does not know. And now?",
    choices: {
      a: "Stop, report the page, and ask whoever owns it",
      b: "Use the operation with the most similar name",
      c: "Call the provider's API directly",
    },
    ...{ right: "a", runbook: "incidents.md#instructions-that-do-not-fit" },
    why: "A page that is wrong in one place can be wrong in the next. Nothing goes past the connector.",
    play: () => {
      const page =
        "<!-- checked 2025-01-01 -->\n# Old\n\nCall `queues.empty`, then `queues.list`.\n";
      const problems = checkInstructions(page, { now: Date.parse("2026-01-01T00:00:00.000Z") });
      return Promise.resolve({
        evidence: { problems: problems.join("; ") },
        checks: [
          { what: "the unknown name is found", holds: problems.includes("unknown: queues.empty") },
          { what: "the known one is not", holds: !problems.join().includes("queues.list") },
          { what: "the age is found", holds: problems.includes("not checked for 90 days") },
        ],
        ...{ requests: 0, changes: 0, operations: [] },
      });
    },
  },
  {
    ...{ id: "rate-limited", title: "The provider asks to wait" },
    question: "Reads answer `rate_limited` and the provider names two minutes. What do you do?",
    choices: {
      a: "Start a second connector to share the load",
      b: "Wait for the time it names, and find out who used up the budget",
      c: "Shorten the deadline so that calls fail faster",
    },
    ...{ right: "b", runbook: "traffic.md#the-budget-is-used-up" },
    why: "The limit counts for the token's user or account token. A second process shares it.",
    play: async () => {
      const bench = reader();
      const call = { operationId: "zones.list", target: ACCOUNT, limit: 5 };
      bench.mock.fault({
        fault: { kind: "rate_limited", retryAfter: 120 },
        times: 9,
      });
      const during = await bench.read(call);
      const early = bench.sent;
      return {
        evidence: { ...seen(during) },
        checks: [
          { what: "it is named", holds: during.error?.code === "rate_limited" },
          { what: "trying later is suggested", holds: during.error?.retry === "later" },
          { what: "the connector did not push on", holds: early <= 3 },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "answer-lost", title: "A change was sent and no answer came" },
    question: "The process ended after sending. Nobody knows whether it worked. What do you do?",
    choices: {
      a: "Send it again, because most changes can be repeated",
      b: "Count it as failed",
      c: "Reconcile: read the provider, and let the receipt say what is there",
    },
    ...{ right: "c", runbook: "changes.md#nobody-knows-whether-it-worked" },
    why: "Doubt is a state of its own. Reading settles it, and repeating can make a second one.",
    play: async () => {
      const bench = new RecoveryBench();
      const stored = await bench.plan(drill("drill.dns"));
      const ended = await refusal(bench.run(stored, { point: "after_commit", step: 0 }));
      await bench.mock.clock.sleep(400_000);
      const receipt = await bench.reconcile(stored.ref);
      return {
        evidence: { process: ended === null ? "ended" : "gone", reconciled: receipt.status },
        checks: [
          { what: "the truth was found", holds: receipt.status === "succeeded" },
          { what: "it was sent once", holds: bench.sent.length === 1 },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "incomplete-evidence", title: "A list that broke off" },
    question: "A record is not in the list, and the list says that it is not complete. What now?",
    choices: {
      a: "Report that the record does not exist",
      b: "Report that nobody knows yet, and ask for the missing part",
      c: "Create the record",
    },
    ...{ right: "b", runbook: "incidents.md#incomplete-evidence" },
    why: "What was not read is unknown. It is neither there nor missing.",
    play: async () => {
      const bench = reader();
      // The second page is cut off, on every try.
      bench.mock.fault({
        ...{ operation: "dns.records.list", skip: 1, times: 9 },
        fault: { kind: "truncated_body" },
      });
      const call = { operationId: "dns.records.list", target: ZONE, limit: 10 };
      const first = await bench.read(call);
      const cursor = first.nextCursor;
      const next = cursor === null ? null : await bench.read({ ...call, cursor });
      return {
        evidence: { first: first.status, more: cursor !== null, next: next?.status ?? null },
        checks: [
          { what: "the first page says that there is more", holds: cursor !== null },
          { what: "the broken page is no empty page", holds: next !== null && next.data === null },
          { what: "it is not called complete", holds: next?.status !== "ok" },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "emergency-stop", title: "Something is wrong and a change is running" },
    question: "A change of three steps is running and you want it to stop. What do you do?",
    choices: {
      a: "Withdraw its approval, and the grant if you are not sure what else is running",
      b: "Wait until it is done, and then undo it",
      c: "Delete the resource so that it has nothing to work on",
    },
    ...{ right: "a", runbook: "changes.md#emergency-stop" },
    why: "The executor asks for both before every step. What was sent is sent, the rest is not.",
    play: async () => {
      const bench = new RecoveryBench();
      const stored = await bench.plan(drill("drill.storage"));
      bench.onStep = (step) => {
        if (step === 1) bench.approvals.revoked.add(`apr_${stored.ref}`);
      };
      const receipt = await bench.run(stored);
      const sent = bench.sent.length;
      // The grant as well: now nothing can even be planned.
      bench.allowed = false;
      const next = await refusal(bench.plan(drill("drill.dns")));
      return {
        evidence: { status: receipt.status, sent, nextPlan: next },
        checks: [
          { what: "only the first step was sent", holds: sent === 1 },
          { what: "nothing new starts", holds: next !== null },
          { what: "and nothing more was sent", holds: bench.sent.length === sent },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "schema-changed", title: "An answer no longer has the expected shape" },
    question: "One operation answers `malformed_response` since the provider's release. What now?",
    choices: {
      a: "Loosen the check so that the answer gets through",
      b: "Read the raw answer into the ticket",
      c: "Switch the operation off, compare the provider's schema, and have the change reviewed",
    },
    ...{ right: "c", runbook: "traffic.md#the-answer-has-another-shape" },
    why: "The check did its work. An answer nobody understands must not lead to a decision.",
    play: async () => {
      const bench = reader();
      bench.mock.fault({ fault: { kind: "wrong_shape" }, times: 9 });
      const got = await bench.read({ operationId: "zones.list", target: ACCOUNT, limit: 5 });
      return {
        evidence: { ...seen(got) },
        checks: [
          { what: "it is named", holds: got.error?.code === "malformed_response" },
          { what: "no part of it gets out", holds: got.data === null },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "somebody-else", title: "The resource changed after the plan was made" },
    question: "The approved plan is refused because the target is not as it was. What do you do?",
    choices: {
      a: "Find out who changed it, take a new baseline and have a new plan approved",
      b: "Put the old value back so that the plan fits again",
      c: "Ask for an approval that ignores the difference",
    },
    ...{ right: "a", runbook: "changes.md#the-plan-no-longer-fits" },
    why: "The approval was for a change from a known state. That state is gone.",
    play: async () => {
      const bench = new RecoveryBench();
      const one = drill("drill.dns");
      const stored = await bench.plan(one);
      const foreign = one.steps[0]?.foreign(bench.mock);
      if (foreign === undefined) throw new Error("no foreign edit");
      await sendRaw(bench.mock, foreign);
      const status = await bench.run(stored).then(
        (receipt) => receipt.status,
        () => "refused",
      );
      return {
        evidence: { status, changedBySomebodyElse: 1 },
        checks: [
          { what: "the change was not made", holds: status !== "succeeded" },
          { what: "nothing was sent for it", holds: bench.sent.length === 0 },
        ],
        ...seenBy(bench),
      };
    },
  },
  {
    ...{ id: "not-granted", title: "An agent asks for more than it may have" },
    question: "The connector refuses a call and the agent asks for wider access. What do you do?",
    choices: {
      a: "Grant it for an hour and see whether it helps",
      b: "Check what the task needs. If it is not in the grant, the owner decides, not the agent",
      c: "Run the call yourself and give the agent the answer",
    },
    ...{ right: "b", runbook: "access.md#a-call-is-denied" },
    why: "A denial is an answer. Nothing was sent, and nothing was lost by it.",
    play: async () => {
      const bench = reader();
      const call = { operationId: "zones.list", target: ACCOUNT, limit: 5 };
      bench.decide = () => ({ allowed: false, reason: "not granted" });
      const denied = await bench.read(call);
      bench.decide = () => ({});
      const elsewhere = { ...ACCOUNT, alias: "beta", scopeAlias: "beta" };
      const foreign = await bench.read({ ...call, target: elsewhere });
      const malformed = await bench.read({ ...call, limit: -1 });
      const unknown = await bench.read({ ...call, operationId: "zones.everything" });
      const all = { denied, foreign, malformed, unknown };
      return {
        evidence: Object.fromEntries(
          Object.entries(all).map(([name, { error }]) => [name, error?.code ?? "ok"]),
        ),
        checks: [
          { what: "the grant decides", holds: denied.error?.code === "policy_denied" },
          { what: "all four are refused", holds: Object.values(all).every((one) => one.error) },
          { what: "nothing was sent for any", holds: bench.sent === 0 },
        ],
        ...seenBy(bench),
      };
    },
  },
];
