import assert from "node:assert/strict";
import { test } from "node:test";
import { networkKinds } from "../../../src/change/network/index.ts";
import { storageKinds } from "../../../src/change/storage/index.ts";
import { compileSchema } from "../../../src/core/contracts/index.ts";
import { advance, evaluate } from "../../../src/findings/engine/index.ts";
import { propose } from "../../../src/findings/remediation/index.ts";
import { RULES } from "../../../src/findings/rules/index.ts";
import { context, PROFILE, snapshot, START } from "../../findings/engine/world.ts";
import { CASES } from "../../findings/rules/cases.ts";

/** Schemas do not depend on what a network policy lists. */
const NOTHING_LISTED = {
  salt: "synthetic-salt-0123456789-0123456789",
  ...{ records: [], targets: [], routes: [], domains: [], audiences: [], wafRules: [] },
};

// The two sides are written by different people. Each tests its own shape, so a renamed field
// would leave both green and every proposal refused.
void test("every change that a finding proposes is one that the real planner takes", (t) => {
  const kinds = [...networkKinds(NOTHING_LISTED), ...storageKinds([])];
  const checks = new Map(kinds.map((k) => [k.kind, { ...k, check: compileSchema(k.spec) }]));
  const proposed = new Set<string>();
  for (const { name, spoil } of Object.values(CASES).flat()) {
    const seen = snapshot({ at: START - 1, ...spoil });
    const evidence = { snapshot: seen, profile: PROFILE, rules: RULES, now: START };
    for (const finding of advance([], evaluate(seen, PROFILE, RULES, START))) {
      if (finding.status !== "open") continue;
      const { intent, unsupportedChange } = propose(
        context(),
        finding,
        evidence,
        new Set(checks.keys()),
      );
      assert.equal(unsupportedChange, null, `${name}: nobody plans ${String(unsupportedChange)}`);
      if (intent === null) continue;
      const kind = checks.get(intent.changeKind);
      assert.ok(kind, name);
      assert.equal(kind.targetKind, intent.target.kind, name);
      assert.doesNotThrow(() => kind.check(intent.desiredSpec), `${name}: ${intent.changeKind}`);
      proposed.add(intent.changeKind);
    }
  }
  assert.deepEqual([...proposed].sort(), ["dns.record", "r2.public_access", "zone.setting"]);
  t.diagnostic(`synthetic: ${String(proposed.size)} kinds of change proposed and accepted`);
});
