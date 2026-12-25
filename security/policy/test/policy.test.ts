import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderMatrix } from "../src/cli.ts";
import { lintPolicy, loadPolicy, type Policy } from "../src/index.ts";
import { loaded } from "./helpers.ts";

const root = new URL("../../../", import.meta.url);
const threats = JSON.parse(readFileSync(new URL("../threats.json", import.meta.url), "utf8")) as {
  threats: {
    id: string;
    severity: string;
    tests: string[];
    recovery: string;
    owner: string;
    recoveryOwner: string;
  }[];
  recoveries: Record<string, string>;
};

const mutate = (f: (p: Policy) => void) => {
  const p = structuredClone(loaded.policy);
  f(p);
  return lintPolicy(p);
};

test("a policy that widens authority does not load", () => {
  assert.deepEqual(lintPolicy(loaded.policy), []);
  const fixed: [string, (p: Policy) => void][] = [
    ["classifications are fixed", (p) => p.classifications.reverse()],
    [
      "must be able to halt",
      (p) => {
        for (const rule of p.principals["research-reader"]!.allow)
          rule.tools = rule.tools.filter((t) => t !== "runtime.halt");
      },
    ],
    [
      "may not approve",
      (p) =>
        p.principals["independent-reviewer"]!.allow.push({
          tools: ["patch.promote"],
          requires: ["reviewed", "approval"],
        }),
    ],
    ...loaded.policy.protectedPaths.map((path): [string, (p: Policy) => void] => [
      `must include ${path}`,
      (p) => (p.protectedPaths = p.protectedPaths.filter((x) => x !== path)),
    ]),
    ...loaded.policy.protectedNames.map((name): [string, (p: Policy) => void] => [
      `must include ${name}`,
      (p) => (p.protectedNames = p.protectedNames.filter((x) => x !== name)),
    ]),
  ];
  for (const [expected, f] of fixed)
    assert.ok(
      mutate(f).some((problem) => problem.includes(expected)),
      expected,
    );
  const cases: [string, (p: Policy) => void][] = [
    [
      "default",
      (p) => {
        (p as { default: string }).default = "allow";
      },
    ],
    [
      "forbidden",
      (p) => {
        p.operations.push("sign");
      },
    ],
    [
      "forbidden",
      (p) => {
        p.resourceTypes.push("wallet");
      },
    ],
    [
      "review or approve",
      (p) => {
        p.principals["engineering-writer"]!.allow.push({ tools: ["review.submit"] });
      },
    ],
    [
      "may not approve",
      (p) => {
        p.principals["independent-reviewer"]!.allow.push({ tools: ["approval.record"] });
      },
    ],
    [
      "may not execute",
      (p) => {
        p.principals["engineering-writer"]!.allow.push({ tools: ["runner.execute"] });
      },
    ],
    [
      "two rules",
      (p) => {
        p.principals["engineering-writer"]!.allow.push({ tools: ["repo.write"] });
      },
    ],
    [
      "bad classification",
      (p) => {
        p.principals["human-approver"]!.maxClassification = "secret";
      },
    ],
    [
      "unbounded requests",
      (p) => {
        p.principals["gpu-worker"]!.budget.requests = Infinity;
      },
    ],
    [
      "unbounded principal",
      (p) => {
        p.profiles["new-role"] = "admin";
      },
    ],
    [
      "unknown requirement",
      (p) => {
        p.principals["gpu-worker"]!.allow[0]!.requires = ["trust-me"];
      },
    ],
    [
      "unknown top-level",
      (p) => {
        (p as unknown as Record<string, unknown>)["override"] = true;
      },
    ],
  ];
  const rule = (p: Policy, principal: string, tool: string) =>
    p.principals[principal]!.allow.find((r) => r.tools.includes(tool))!;
  const loosened: [string, (p: Policy) => void][] = [
    [
      "unknown property",
      (p) => {
        const r = rule(p, "engineering-writer", "repo.write") as unknown as Record<string, unknown>;
        r["require"] = r["requires"];
        delete r["requires"];
      },
    ],
    [
      "repo.write must include lease",
      (p) => {
        delete rule(p, "engineering-writer", "repo.write").requires;
      },
    ],
    [
      "browser.render must include isolation:vm",
      (p) => {
        rule(p, "artwork-worker", "browser.render").requires = ["admission"];
      },
    ],
    [
      "neverGranted must include sign",
      (p) => {
        p.neverGranted = [];
      },
    ],
    [
      "neverReachable must include wallet",
      (p) => {
        p.neverReachable = [];
      },
    ],
    [
      "not known to the engine",
      (p) => {
        p.tools["wallet.open"] = { operation: "read", resourceTypes: ["memory"] };
      },
    ],
    [
      "wider than the engine allows",
      (p) => {
        p.tools["repo.write"]!.resourceTypes.push("product-repo");
      },
    ],
    [
      "openPaths is too wide",
      (p) => {
        p.openPaths.push("security/*/src");
      },
    ],
    [
      "protectedPaths must include security",
      (p) => {
        p.protectedPaths = [];
      },
    ],
    [
      "protectedNames must include CLAUDE.md",
      (p) => {
        p.protectedNames = [];
      },
    ],
  ];
  for (const [text, change] of [...cases, ...loosened])
    assert.ok(
      mutate(change).some((m) => m.includes(text)),
      text,
    );
  assert.throws(
    () => loadPolicy(JSON.stringify({ ...loaded.policy, default: "allow" })),
    /policy rejected/,
  );
});

test("each threat has an owner, a recovery and tests that exist", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const t of threats.threats) {
    assert.ok(loaded.policy.profiles[t.owner] && loaded.policy.profiles[t.recoveryOwner], t.id);
    assert.ok(threats.recoveries[t.recovery], t.id);
    assert.ok(readme.includes(`### ${t.recovery} `), `${t.recovery} is documented`);
    assert.ok(t.tests.length > 0, `${t.id} has a negative fixture`);
    for (const ref of t.tests) {
      const [file, name] = ref.split("#") as [string, string];
      const path = fileURLToPath(new URL(file, root));
      assert.ok(existsSync(path), `${t.id}: ${file} is missing`);
      assert.match(
        readFileSync(path, "utf8"),
        new RegExp(`\\btest\\(\\s*"${name}\\b`),
        `${t.id}: ${ref}`,
      );
    }
  }
});

test("every data flow names its denial and a registered threat", () => {
  const ids = new Set(threats.threats.map((t) => t.id));
  const covered = new Set(loaded.policy.flows.flatMap((f) => f.threats));
  for (const f of loaded.policy.flows) {
    assert.ok(f.denyWhen.length > 0);
    for (const id of f.threats) assert.ok(ids.has(id), id);
  }
  assert.deepEqual(
    [...ids].filter((id) => !covered.has(id)),
    [],
  );
});

test("the README matrix is generated from the policy", () => {
  assert.ok(
    readFileSync(new URL("../README.md", import.meta.url), "utf8").includes(renderMatrix()),
  );
});

test("the policy file on disk is the one that was reviewed", () => {
  // Also covers edits that the lint cannot judge, such as another profile map.
  const dir = mkdtempSync(join(tmpdir(), "gart-policy-"));
  try {
    cpSync(new URL("../", import.meta.url), join(dir, "policy"), {
      recursive: true,
      filter: (from) => !from.includes("node_modules"),
    });
    const file = join(dir, "policy", "policy.json");
    const load = () =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { loadPolicy } from ${JSON.stringify(join(dir, "policy/src/policy.ts"))}; loadPolicy();`,
        ],
        { encoding: "utf8" },
      );
    symlinkSync(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(dir, "policy/node_modules"),
    );
    assert.equal(load().status, 0, load().stderr);
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      text.replace(
        '"typescript-engineer": "engineering-writer"',
        '"typescript-engineer": "human-approver"',
      ),
    );
    assert.match(load().stderr, /not the reviewed version/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
