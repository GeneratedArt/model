import assert from "node:assert/strict";
import { it } from "node:test";
import {
  compileSchema,
  type ErrorCode,
  type OperationDescriptor,
  type Outcome,
  parseOutcome,
} from "@generatedart/cloudflare";
import type { Tool } from "@generatedart/cloudflare/inventory/graph";
import { ACCOUNT, context, SIBLING, type TestHost, ZONE } from "./support.ts";

/** What a scripted answer holds and no outcome may show. */
export const CANARY = "canary-private-value";

export interface Case {
  tool: Tool<never>;
  input: Record<string, unknown>;
  /** An input that names a resource nobody granted. */
  foreign: Record<string, unknown>;
}

export const run = <O>(tool: Tool<never, O>, host: TestHost, input: unknown, c = context()) =>
  tool.run(host, c, input as never);

/** Runs a tool and checks that its answer fits its own schema and shows nothing private. */
export async function check<O>(
  tool: Tool<never, O>,
  host: TestHost,
  input: unknown,
): Promise<Outcome<O>> {
  const before = host.client.sent.length;
  const outcome = await run(tool, host, input);
  parseOutcome(outcome, compileSchema<Outcome<O>>(tool.outputSchema));
  const text = JSON.stringify(outcome);
  for (const secret of [
    CANARY,
    ACCOUNT,
    SIBLING,
    ZONE,
    ...host.directory.rows.filter((r) => r.ref.kind !== "zone_setting").map((r) => r.id),
  ]) {
    // Names such as "assets" are IDs too. Only long ones can be told from ordinary words.
    if (secret.length >= 20) assert.ok(!text.includes(secret), `shows ${secret}`);
  }
  assert.equal(outcome.provenance.evidenceClass, "synthetic");
  assert.equal(outcome.provenance.coverage.pages, null);
  assert.equal(outcome.provenance.requests, host.client.sent.length - before);
  return outcome;
}

const FAULTS: [ErrorCode, Outcome<unknown>["status"]][] = [
  ["unauthorized", "denied"],
  ["forbidden", "denied"],
  ["not_found", "failed"],
  ["conflict", "failed"],
  ["rate_limited", "unavailable"],
  ["provider_unavailable", "unavailable"],
  ["not_entitled", "unavailable"],
  ["malformed_response", "failed"],
];

/** Rules that hold for every tool that reads from the provider. */
export function adapterContract(make: () => TestHost, cases: Case[]): void {
  for (const { tool, input, foreign } of cases) {
    it(`${tool.name}: answers completely, and sends nothing when it must refuse`, async () => {
      const good = make();
      const answer = await check(tool, good, input);
      assert.ok(answer.status === "ok" || answer.status === "partial", JSON.stringify(answer));
      assert.ok(good.client.sent.length > 0);
      assert.ok(good.client.sent.every((s) => tool.operations.includes(s.call.operationId)));

      const refused = async (code: ErrorCode, change: (h: TestHost) => void, asked = input) => {
        const h = make();
        change(h);
        const o = await run(tool, h, asked);
        assert.equal(o.error?.code, code);
        assert.equal(o.data, null);
        assert.equal(h.client.sent.length, 0);
        assert.equal(o.provenance.requests, 0);
        return o;
      };
      const nothing = () => undefined;
      await refused("invalid_request", nothing, { ...input, accountId: ACCOUNT });
      await refused("invalid_request", nothing, { ...input, url: "https://example.test" });
      await refused("invalid_request", nothing, null as never);
      await refused("policy_denied", nothing, foreign);
      await refused("policy_denied", (h) => (h.directory.rows = []));
      await refused("policy_denied", (h) => (h.authorizer.rule = () => false));
      // Policy and the alias directory must speak about the same grant.
      await refused("policy_denied", (h) => {
        h.authorizer.authorize = () =>
          Promise.resolve({ allowed: true, reason: "", policyRevision: "p", grantRevision: "g-9" });
      });
      await refused("deadline_exceeded", (h) => {
        h.clock.advance(120_000);
      });
      await refused("operation_disabled", (h) => {
        (h.operations as Map<string, OperationDescriptor>).clear();
      });
      const h = make();
      const other = await run(tool, h, input, context({ projectKey: "borealis" }));
      assert.equal(other.error?.code, "policy_denied");
      assert.equal(h.client.sent.length, 0);
      // The answer does not tell a missing resource from one that is not granted.
      const unknown = await run(tool, make(), foreign);
      assert.deepEqual(unknown.error, other.error);
    });

    it(`${tool.name}: keeps provider faults apart and asks once`, async () => {
      for (const [code, status] of FAULTS) {
        const h = make();
        const paths = [...h.client.answers.keys()];
        for (const path of paths) h.client.answers.set(path, [{ error: code }]);
        const o = await check(tool, h, input);
        assert.equal(o.status, status, code);
        assert.equal(o.error?.code, code);
        if (code === "rate_limited") assert.equal(o.error.retryAfterMs, 2000);
        const asked = h.client.sent.map((s) => `${s.path} ${JSON.stringify(s.call.params)}`);
        assert.equal(new Set(asked).size, asked.length, "retries belong to the transport");
      }
    });

    it(`${tool.name}: returns nothing once the grant has changed`, async () => {
      const h = make();
      h.client.before = () => {
        h.directory.revision = "grant-2";
      };
      const o = await run(tool, h, input);
      assert.equal(o.error?.code, "policy_denied");
      assert.equal(o.data, null);
      const late = make();
      late.client.before = () => {
        late.authorizer.rule = () => false;
      };
      assert.equal((await run(tool, late, input)).data, null);
    });
  }
}
