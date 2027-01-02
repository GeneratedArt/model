import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digestOf, sha256 } from "@generatedart/security-policy";
import { inspectRuntimeBundle, PROFILES, Runner, type Job, type RunContext } from "../src/index.ts";
import { installRuntimeBundle, matchesBundle } from "../src/bundles.ts";
import { isX64Kernel, NATIVE_PROFILES } from "../src/native-profiles.ts";
import { ociSpec } from "../src/oci.ts";

const ctx: RunContext = {
  subject: "runner-agent",
  profile: "engineering-runner",
  project: "generatedart-model",
  now: 1,
  halted: false,
  instructionOrigin: "task",
  usage: { requests: 0, bytes: 0, wallMs: 0 },
  resourceClassification: "internal",
};

test("a private runtime closure is copied exactly, and dependency substitution fails closed", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gart-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "src");
  const stage = join(root, "stage");
  mkdirSync(join(src, "toolchain/bin"), { recursive: true });
  mkdirSync(join(src, "lib"));
  mkdirSync(stage);
  writeFileSync(join(src, "toolchain/bin/python3"), "inert executable-shaped test bytes");
  writeFileSync(join(src, "lib/dependency"), "original dependency");
  const pin = { directory: src, digest: inspectRuntimeBundle(src).digest };
  const staged = installRuntimeBundle(stage, pin, "/toolchain/bin/python3");
  assert.deepEqual(staged.roots, ["toolchain", "lib"]);
  assert.equal(matchesBundle(staged), true);

  writeFileSync(join(src, "lib/dependency"), "replacement dependency");
  assert.throws(
    () => installRuntimeBundle(stage, pin, "/toolchain/bin/python3"),
    /RUNTIME_BUNDLE_DIGEST/u,
  );
  assert.equal(matchesBundle(staged), true);
  symlinkSync("/dev/null", join(src, "lib/link"));
  assert.throws(() => inspectRuntimeBundle(src), /NOT_A_REGULAR_FILE/u);
  rmSync(join(src, "lib/link"));
  writeFileSync(join(src, "not-in-the-runtime"), "inert file");
  assert.throws(() => inspectRuntimeBundle(src), /RUNTIME_BUNDLE_LAYOUT/u);
});

test("CPU profiles retain the read-only, network-isolated OCI envelope", () => {
  for (const [id, profile] of Object.entries(NATIVE_PROFILES)) {
    const executeInput = id === "rust-kernel";
    const spec = ociSpec({
      rootfs: "/rootfs",
      input: "/input-source",
      output: "/output-source",
      toolchain: "/node",
      libraries: [],
      argv: [],
      limits: profile.limits,
      hostIdBase: 1_000_000,
      cgroup: "review",
      native: {
        executable: profile.executable ?? "/input/kernel",
        directory: "/snapshot",
        roots: ["toolchain", "lib64"],
        executeInput,
      },
    }) as {
      root: { readonly: boolean };
      process: { args: string[]; noNewPrivileges: boolean };
      mounts: { destination: string; options: string[] }[];
      linux: { namespaces: { type: string }[]; resources: { devices: { allow: boolean }[] } };
    };
    assert.deepEqual(spec.process.args, [profile.executable ?? "/input/kernel"]);
    assert.equal(spec.root.readonly, true);
    assert.equal(spec.process.noNewPrivileges, true);
    assert.ok(spec.linux.namespaces.some(({ type }) => type === "network"));
    assert.deepEqual(
      spec.linux.resources.devices.map(({ allow }) => allow),
      [false],
    );
    const input = spec.mounts.find(({ destination }) => destination === "/input");
    const runtime = spec.mounts.find(({ destination }) => destination === "/toolchain");
    assert.ok(input && runtime);
    assert.ok(input.options.includes("ro") && runtime.options.includes("ro"));
    assert.equal(input.options.includes("noexec"), !executeInput);
  }
  assert.ok(PROFILES.profiles["node-test"]);
});

test("new runtime profiles refuse unbound proposals and closed entry shapes before reading input", async (t) => {
  const pin = { directory: "/not-opened", digest: sha256("synthetic runtime manifest") };
  const stateDir = mkdtempSync(join(tmpdir(), "gart-native-profile-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const runner = await Runner.create({
    stateDir,
    runtimeBundles: { "python-script": pin, "rust-build": pin },
  });
  const requested: Job = {
    schema: "generatedart.job/v1",
    jobId: "study",
    profile: "python-script",
    entries: ["main.py"],
    artifacts: [],
    limits: { wallMs: 1000 },
  };
  const input = "/not-opened";
  const identity = runner.identityFor("python-script");
  assert.ok(identity.toolchainDigest);
  assert.notEqual(identity.toolchainDigest, runner.identityFor("rust-build").toolchainDigest);
  assert.equal(runner.identityFor("rust-kernel").toolchainDigest, null);
  const current = () => ({
    approval: {
      schema: "generatedart.execution-approval/v1" as const,
      project: ctx.project,
      jobDigest: digestOf(requested),
      inputDigest: sha256("expected fixture"),
      policyDigest: identity.policyDigest,
      toolchainDigest: identity.toolchainDigest!,
      expiresAt: 100,
    },
    now: ctx.now,
  });
  const denied = await runner.run(requested, input, ctx);
  assert.equal(denied.receipt.reason, "EXECUTION_APPROVAL_UNAVAILABLE");
  const entry = await runner.runBound({ ...requested, entries: ["other.py"] }, input, ctx, current);
  assert.equal(entry.receipt.reason, "PROFILE_ENTRY");
  const changed = await runner.runBound(
    { ...requested, limits: { wallMs: 1500 } },
    input,
    ctx,
    current,
  );
  assert.equal(changed.receipt.reason, "EXECUTION_APPROVAL_SCOPE");
  const forged = await runner.runBound(requested, input, ctx, () => ({
    ...current(),
    approval: { ...current().approval, tool: "shell" },
  }));
  assert.equal(forged.receipt.reason, "EXECUTION_APPROVAL_MALFORMED");
  for (const result of [denied, entry, changed, forged]) {
    assert.equal(result.receipt.inputDigest, null);
    assert.equal(result.evidence, null);
  }
});

test("empty input directories affect an approval's filesystem digest", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gart-bundle-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "toolchain/bin"), { recursive: true });
  writeFileSync(join(root, "toolchain/bin/python3"), "inert fixture");
  const original = inspectRuntimeBundle(root);
  mkdirSync(join(root, "toolchain/extra"));
  const changed = inspectRuntimeBundle(root);
  assert.notEqual(changed.digest, original.digest);
  assert.equal(changed.files, original.files);
});

test("the native launch slot rejects scripts, truncated binaries and other architectures", () => {
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46);
  header.set([2, 1, 1], 4);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(62, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt16LE(64, 52);
  assert.equal(isX64Kernel(header), true);
  assert.equal(isX64Kernel(header.subarray(0, 63)), false);
  assert.equal(isX64Kernel(Buffer.from("#!/bin/sh")), false);
  header.writeUInt16LE(183, 18);
  assert.equal(isX64Kernel(header), false);
});
