import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  evaluate,
  MemoryNonceStore,
  pathSubject,
  type Reason,
  type TrustedContext,
} from "../src/index.ts";
import { approve, context, D, loaded, NOW, promoteContext, request } from "./helpers.ts";

const expect = (req: unknown, ctx: TrustedContext, reason: Reason) => {
  const d = evaluate(loaded, req, ctx);
  assert.equal(d.reason, reason);
  assert.equal(d.effect, reason === "ALLOWED" ? "allow" : "deny");
};
const lease = {
  project: "generatedart-model",
  paths: ["packages/memory"],
  epoch: 3,
  expiresAt: NOW + 1000,
};
const write = (path: string, digest?: string) =>
  request("repo.write", "model-repo", { path, ...(digest ? { digest } : {}) });
const writer = (over: Partial<TrustedContext> = {}) =>
  context("typescript-engineer", { lease, currentLeaseEpoch: 3, ...over });

test("every profile inherits one bounded principal", () => {
  const profiles = Object.entries(loaded.policy.profiles);
  assert.equal(profiles.length, 20);
  for (const [, principal] of profiles) assert.ok(loaded.policy.principals[principal]);
});

test("every profile x tool pair outside the matrix is denied", () => {
  let denied = 0;
  for (const [profile, principal] of Object.entries(loaded.policy.profiles)) {
    const granted = new Set(loaded.policy.principals[principal]!.allow.flatMap((r) => r.tools));
    for (const [tool, spec] of Object.entries(loaded.policy.tools)) {
      if (granted.has(tool)) continue;
      for (const type of spec.resourceTypes) {
        expect(request(tool, type), context(profile), "NOT_GRANTED");
        denied++;
      }
    }
  }
  assert.ok(denied > 250, `${denied} denials`);
});

test("no profile can use a forbidden operation or reach a forbidden resource", () => {
  for (const profile of Object.keys(loaded.policy.profiles)) {
    for (const operation of loaded.policy.neverGranted) {
      expect(
        { ...request("repo.read", "model-repo"), operation },
        context(profile),
        "FORBIDDEN_OPERATION",
      );
    }
    for (const type of loaded.policy.neverReachable) {
      expect(request("repo.read", type), context(profile), "FORBIDDEN_RESOURCE");
    }
  }
});

test("the intended path works for each kind of principal", () => {
  expect(request("repo.read", "model-repo"), context("repository-qa"), "ALLOWED");
  expect(write("packages/memory/src/a.ts"), writer(), "ALLOWED");
  expect(
    request("runner.execute", "engineering-job"),
    context("engineering-runner", { isolation: { level: "container", gpu: false } }),
    "ALLOWED",
  );
  expect(
    request("review.submit", "patch"),
    context("security-reviewer", { subjectAuthor: "typescript-engineer-agent" }),
    "ALLOWED",
  );
  expect(
    request("patch.promote", "patch", { digest: D("a") }),
    promoteContext(approve()),
    "ALLOWED",
  );
});

test("unknown tools, mislabelled tools and unknown profiles are denied", () => {
  for (const tool of ["shell", "constructor", "__proto__", "toString", "repo.write "]) {
    expect(
      { ...request("repo.read", "model-repo"), tool },
      context("repository-qa"),
      "UNKNOWN_TOOL",
    );
  }
  expect(
    { ...request("repo.read", "model-repo"), operation: "write" },
    context("repository-qa"),
    "TOOL_MISMATCH",
  );
  expect(request("repo.read", "model-repo"), context("constructor"), "UNKNOWN_PROFILE");
  expect(
    { ...request("repo.read", "model-repo"), profile: "programme-owner" },
    context("repository-qa"),
    "MALFORMED",
  );
  expect(null, context("repository-qa"), "MALFORMED");
});

test("T01 instructions found in content cannot call a tool", () => {
  for (const instructionOrigin of [
    "document",
    "repository",
    "model-output",
    "ci-output",
  ] as const) {
    expect(
      write("packages/memory/src/a.ts"),
      writer({ instructionOrigin }),
      "INJECTED_INSTRUCTION",
    );
    expect(
      request("drive.read", "drive-document"),
      context("drive-librarian", { instructionOrigin }),
      "INJECTED_INSTRUCTION",
    );
  }
});

test("T02 hostile repository paths are refused", () => {
  const bad = [
    "../x",
    "/etc/passwd",
    "packages/memory/../../x",
    "packages\\memory\\x",
    "packages/memory/.git/hooks/pre-commit",
    "packages/memory/.GIT/config",
    "packages/memory//x",
    "packages/memory/x\u0000.ts",
    "packages/memory/\u202ets.x",
    "packages/memory/e\u0301.ts",
    "C:/x",
    "",
  ];
  for (const path of bad) expect(write(path), writer(), "PATH_REJECTED");
  expect(write("packages/memory-evil/x.ts"), writer(), "PATH_OUTSIDE_LEASE");
});

test("T03 dependency bytes must match a reviewed pin", () => {
  const dep = request("dependency.ingest", "dependency", { digest: D("a") });
  const p = (expectedDigest: string, observedDigest: string) => ({
    expectedDigest,
    observedDigest,
    format: "tarball",
  });
  expect(dep, context("engineering-runner"), "PROVENANCE_MISSING");
  expect(dep, context("engineering-runner", { provenance: p("", D("a")) }), "PROVENANCE_MISSING");
  expect(
    dep,
    context("engineering-runner", { provenance: p(D("a"), D("b")) }),
    "PROVENANCE_MISMATCH",
  );
  // Metadata that agrees with itself but not with the request.
  expect(
    dep,
    context("engineering-runner", { provenance: p(D("b"), D("b")) }),
    "PROVENANCE_MISMATCH",
  );
  expect(dep, context("engineering-runner", { provenance: p(D("a"), D("a")) }), "ALLOWED");
});

test("T04 weight formats that can run code are refused even when pinned", () => {
  const weights = request("dependency.ingest", "model-weights", { digest: D("a") });
  for (const [format, reason] of [
    ["pickle", "FORMAT_CAN_EXECUTE"],
    ["pt", "FORMAT_CAN_EXECUTE"],
    ["", "FORMAT_CAN_EXECUTE"],
    ["zip", "FORMAT_CAN_EXECUTE"],
    ["tarball", "FORMAT_CAN_EXECUTE"],
    ["binary", "FORMAT_CAN_EXECUTE"],
    ["safetensors", "ALLOWED"],
    ["gguf", "ALLOWED"],
  ] as const) {
    expect(
      weights,
      context("engineering-runner", {
        provenance: { expectedDigest: D("a"), observedDigest: D("a"), format },
      }),
      reason,
    );
  }
});

test("T05 secrets are unreachable and a downgraded label does not help", () => {
  expect(request("evidence.read", "secret"), context("programme-owner"), "FORBIDDEN_RESOURCE");
  const mislabelled = request("evidence.read", "evidence-store", { classification: "public" });
  expect(
    mislabelled,
    context("repository-qa", { resourceClassification: "restricted" }),
    "CLASSIFICATION",
  );
  expect(mislabelled, context("repository-qa", { resourceClassification: null }), "CLASSIFICATION");
  // Within the ceiling, but the caller understated the class.
  expect(
    mislabelled,
    context("repository-qa", { resourceClassification: "internal" }),
    "CLASSIFICATION",
  );
  expect(
    request("evidence.read", "evidence-store", { classification: "private" }),
    context("repository-qa", { resourceClassification: "private" }),
    "CLASSIFICATION",
  );
});

test("T06 forged, self-issued, stale, replayed and transplanted approvals fail", () => {
  const promote = request("patch.promote", "patch", { digest: D("a") });
  expect(promote, promoteContext(undefined), "APPROVAL_MISSING");
  expect(promote, promoteContext({ approved: true }), "APPROVAL_MALFORMED");
  expect(
    promote,
    promoteContext(approve({}, generateKeyPairSync("ed25519").privateKey)),
    "APPROVAL_FORGED",
  );
  const edited = approve();
  edited.approval.expiresAt += 1;
  expect(promote, promoteContext(edited), "APPROVAL_FORGED");
  expect(promote, promoteContext(approve({ approver: "owner-2" })), "APPROVAL_UNKNOWN_KEY");
  expect(
    promote,
    promoteContext(approve({ author: "owner-1" }), { subjectAuthor: "owner-1" }),
    "APPROVAL_SELF",
  );
  // The approval names someone else, but the host knows the approver wrote it.
  expect(promote, promoteContext(approve(), { subjectAuthor: "owner-1" }), "APPROVAL_SELF");
  expect(promote, promoteContext(approve({ subjectDigest: D("b") })), "APPROVAL_WRONG_SUBJECT");
  expect(promote, promoteContext(approve({ policyDigest: D("0") })), "APPROVAL_WRONG_SUBJECT");
  expect(promote, promoteContext(approve({ tool: "repo.write" })), "APPROVAL_WRONG_SUBJECT");
  expect(promote, promoteContext(approve(), { observedDigest: D("c") }), "APPROVAL_WRONG_SUBJECT");
  // The approval fits the bytes on disk, but the request names other bytes.
  expect(
    promote,
    promoteContext(approve({ subjectDigest: D("c") }), { observedDigest: D("c") }),
    "APPROVAL_WRONG_SUBJECT",
  );
  expect(promote, promoteContext(approve({ expiresAt: NOW })), "APPROVAL_STALE");
  expect(promote, promoteContext(approve({ expiresAt: NOW + 10 ** 9 })), "APPROVAL_STALE");
  expect(
    promote,
    promoteContext(approve(), { revokedApprovals: new Set(["appr-1"]) }),
    "APPROVAL_REVOKED",
  );
  const once = approve();
  const nonces = new MemoryNonceStore();
  expect(promote, promoteContext(once, { nonces }), "ALLOWED");
  expect(promote, promoteContext(once, { nonces }), "APPROVAL_REPLAYED");
});

test("T06 a reviewer cannot review its own work, nor promote", () => {
  expect(
    request("review.submit", "patch"),
    context("patch-verifier", { subjectAuthor: "x" }),
    "UNKNOWN_PROFILE",
  );
  expect(
    request("review.submit", "patch"),
    context("security-reviewer", { subjectAuthor: "security-reviewer-agent" }),
    "SELF_REVIEW",
  );
  expect(request("review.submit", "patch"), context("security-reviewer"), "SELF_REVIEW");
  expect(
    request("patch.promote", "patch", { digest: D("a") }),
    { ...promoteContext(approve()), profile: "security-reviewer" },
    "NOT_GRANTED",
  );
});

test("T07 artwork needs a VM and an admission receipt; a container is not enough", () => {
  const art = request("browser.render", "artwork-job", { digest: D("a") });
  const gpu = request("gpu.render", "gpu-job", { digest: D("a") });
  expect(art, context("artwork-browser", { admissionDigest: D("a") }), "ISOLATION_BLOCKED");
  expect(
    art,
    context("artwork-browser", {
      admissionDigest: D("a"),
      isolation: { level: "container", gpu: true },
    }),
    "ISOLATION_BLOCKED",
  );
  expect(
    art,
    context("artwork-browser", { isolation: { level: "vm", gpu: false } }),
    "NOT_ADMITTED",
  );
  expect(
    art,
    context("artwork-browser", { admissionDigest: D("b"), isolation: { level: "vm", gpu: false } }),
    "NOT_ADMITTED",
  );
  expect(
    art,
    context("artwork-browser", { admissionDigest: D("a"), isolation: { level: "vm", gpu: false } }),
    "ALLOWED",
  );
  expect(
    gpu,
    context("shader-gpu", { admissionDigest: D("a"), isolation: { level: "vm", gpu: false } }),
    "ISOLATION_BLOCKED",
  );
  expect(
    request("runner.execute", "engineering-job"),
    context("engineering-runner", { isolation: { level: "bogus" as "vm", gpu: false } }),
    "ISOLATION_BLOCKED",
  );
});

test("T08 a spent, unknown or negative budget denies, but halting still works", () => {
  for (const requests of [5000, 10 ** 9, NaN, -1]) {
    expect(
      request("repo.read", "model-repo"),
      context("repository-qa", { usage: { requests, bytes: 0, wallMs: 0 } }),
      "BUDGET_EXHAUSTED",
    );
  }
  expect(
    request("runtime.halt", "runtime"),
    context("repository-qa", { usage: { requests: 10 ** 9, bytes: 0, wallMs: 0 } }),
    "ALLOWED",
  );
});

test("T08 a halted system refuses everything except another halt", () => {
  expect(request("repo.read", "model-repo"), context("repository-qa", { halted: true }), "HALTED");
  expect(
    request("repo.read", "model-repo"),
    context("repository-qa", { halted: undefined as unknown as boolean }),
    "HALTED",
  );
  expect(request("runtime.halt", "runtime"), context("repository-qa", { halted: true }), "ALLOWED");
});

test("T09 consent is checked per purpose, expiry and withdrawal", () => {
  const read = request("drive.read", "drive-document");
  const c = (over = {}) =>
    context("drive-librarian", {
      consent: { purpose: "read", expiresAt: NOW + 1, revoked: false, ...over },
    });
  expect(read, context("drive-librarian"), "CONSENT_MISSING");
  expect(read, c(), "ALLOWED");
  expect(read, c({ expiresAt: NOW }), "CONSENT_STALE");
  expect(read, c({ revoked: true }), "CONSENT_STALE");
  expect(read, c({ revoked: undefined }), "CONSENT_STALE");
  expect(read, c({ expiresAt: NaN }), "CONSENT_STALE");
  expect(read, { ...c(), now: NaN }, "HOST_CONTEXT");
  expect(read, c({ purpose: "ingest" }), "CONSENT_STALE");
});

test("T12 writes need a live, matching lease", () => {
  expect(write("packages/memory/src/a.ts"), context("typescript-engineer"), "LEASE_MISSING");
  expect(write("packages/memory/src/a.ts"), writer({ currentLeaseEpoch: 4 }), "LEASE_STALE");
  expect(
    write("packages/memory/src/a.ts"),
    writer({ lease: { ...lease, expiresAt: NOW } }),
    "LEASE_STALE",
  );
  expect(write("packages/memory/src/a.ts"), writer({ now: NaN }), "HOST_CONTEXT");
  expect(write("bench/a.ts"), writer(), "PATH_OUTSIDE_LEASE");
  expect(request("repo.write", "model-repo"), writer(), "PATH_REJECTED");
});

test("T13 a lease over a protected path still needs human approval", () => {
  const wide = {
    ...lease,
    paths: [
      ...["security", ".github", "SECURITY", "CLAUDE.md", ".npmrc", ".pnpmfile.cjs", ".claude"],
      ...["scripts", "docs", "packages"],
    ],
  };
  for (const path of [
    "security/policy/policy.json",
    ".github/workflows/x.yml",
    "SECURITY/Policy/policy.json",
    "CLAUDE.md",
    ".npmrc",
    ".pnpmfile.cjs",
    ".claude/settings.json",
    "scripts/test.mjs",
    "docs/adr/x.md",
    "packages/runner/src/oci.ts",
    "packages/memory/package.json",
    "packages/memory/src/CLAUDE.md",
    ...["CLAUDE.local", "AGENTS.override", "GEMINI", "SKILL", "notes"].map(
      (name) => `packages/memory/src/${name}.md`,
    ),
    "packages/memory/src/\u0430.ts",
    "packages/memory/src/foo.d.css.ts",
    "packages/memory/src/.Claude/settings.json",
    "packages/memory/src",
    "packages/memory/SRC/a.ts",
    // Places where a tool would read configuration.
    "packages/memory/src/eslint.config.js",
    "packages/memory/src/eslint.config.ts",
    "packages/memory/src/tsconfig.json",
    "packages/memory/src/globals.d.ts",
    "packages/memory/src/.prettierrc",
    "packages/memory/src/.eslint.ts",
    "packages/memory/src/CLAUDE.local.md/x.ts/.mcp.json",
    "packages/memory/src/node_modules/x/index.ts",
    "packages/memory/src/run.sh",
    "packages/memory/src/a.js",
  ]) {
    expect(write(path, D("a")), writer({ lease: wide }), "APPROVAL_MISSING");
  }
  expect(
    write("security/policy/policy.json", D("a")),
    {
      ...promoteContext(
        approve({
          tool: "repo.write",
          subjectDigest: pathSubject("security/policy/policy.json", D("a")),
        }),
      ),
      ...writer({ lease: wide }),
    },
    "ALLOWED",
  );
  // The same content elsewhere, or a signature over the content alone.
  for (const subjectDigest of [pathSubject("security/policy/README.md", D("a")), D("a")])
    expect(
      write("security/policy/policy.json", D("a")),
      {
        ...promoteContext(approve({ tool: "repo.write", subjectDigest })),
        ...writer({ lease: wide }),
      },
      "APPROVAL_WRONG_SUBJECT",
    );
});

test("T14 a task cannot read or write another project", () => {
  expect(
    request("repo.read", "product-repo", { project: "generatedart-website" }),
    context("repository-qa"),
    "CROSS_PROJECT",
  );
  expect(
    request("repo.read", "product-repo", { project: "generatedart-website" }),
    context("repository-qa", { project: "generatedart-website" }),
    "ALLOWED",
  );
  expect(
    request("repo.read", "model-repo", { project: "other" }),
    context("repository-qa", { project: "other" }),
    "CROSS_PROJECT",
  );
  expect(
    request("evidence.read", "evidence-store", { project: "generatedart-website" }),
    context("drive-librarian", { project: "generatedart-website" }),
    "CROSS_PROJECT",
  );
});

test("missing host evidence denies", () => {
  const without = (ctx: TrustedContext, key: keyof TrustedContext) => {
    const rest = { ...ctx };
    Reflect.deleteProperty(rest, key);
    return rest;
  };
  const review = context("security-reviewer", { subjectAuthor: "someone" });
  expect(request("review.submit", "patch"), without(review, "subject"), "HOST_CONTEXT");
  expect(request("review.submit", "patch"), { ...review, subject: "" }, "HOST_CONTEXT");
  const noEpoch = { ...lease };
  Reflect.deleteProperty(noEpoch, "epoch");
  expect(
    write("packages/memory/src/a.ts"),
    without(writer({ lease: noEpoch }), "currentLeaseEpoch"),
    "LEASE_STALE",
  );
  const promote = request("patch.promote", "patch", { digest: D("a") });
  expect(promote, without(promoteContext(approve()), "revokedApprovals"), "HOST_CONTEXT");
  const later = { consume: () => Promise.resolve(false) as unknown as boolean };
  expect(promote, promoteContext(approve(), { nonces: later }), "APPROVAL_REPLAYED");
  expect(
    request("repo.read", "model-repo"),
    context("repository-qa", { now: NaN }),
    "HOST_CONTEXT",
  );
  // Stopping the system needs none of this.
  const lost = context("repository-qa", { now: NaN, subject: "" });
  expect(request("runtime.halt", "runtime"), lost, "ALLOWED");
});

test("promotion needs a review of the same digest by someone else", () => {
  const promote = request("patch.promote", "patch", { digest: D("a") });
  const author = "typescript-engineer-agent";
  const rest = promoteContext(approve());
  for (const review of [
    { reviewer: "security-reviewer-agent", digest: D("b"), verdict: "approved" as const },
    { reviewer: "security-reviewer-agent", digest: D("a"), verdict: "rejected" as const },
    ...[rest.subject, author, author.toUpperCase(), `${author} `, ""].map((reviewer) => ({
      reviewer,
      digest: D("a"),
      verdict: "approved" as const,
    })),
  ])
    expect(promote, promoteContext(approve(), { review }), "REVIEW_MISSING");
  const silent = { reviewer: "security-reviewer-agent", digest: D("a") } as never;
  expect(promote, promoteContext(approve(), { review: silent }), "REVIEW_MISSING");
  // The approval has to come from a third person.
  const own = { reviewer: "owner-1", digest: D("a"), verdict: "approved" as const };
  expect(promote, promoteContext(approve(), { review: own }), "APPROVAL_SELF");
  delete rest.review;
  expect(promote, rest, "REVIEW_MISSING");
});
