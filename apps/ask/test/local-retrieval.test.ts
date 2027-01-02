import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localRetrieval } from "../src/local-retrieval.ts";

test("local inference approval binds the repository, revision, classification, source paths and expiry", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "retrieval-approval-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name: string) => join(root, name);
  const approved = file("profile.json");
  mkdirSync(file("packages"), { mode: 0o700 });
  for (const artifact of ["model.onnx", "tokenizer.json"]) {
    writeFileSync(file(artifact), "identity fixture", { mode: 0o600 });
  }
  const project = {
    repositoryId: 7,
    repository: "fixture/model",
    namespace: "model",
    classification: "private" as const,
  };
  const at = new Date();
  const scope = { revision: "a".repeat(40), purpose: "engineering", at: at.toISOString() };
  const profile = {
    version: 1,
    repositoryId: project.repositoryId,
    namespace: project.namespace,
    classification: project.classification,
    revision: scope.revision,
    purpose: scope.purpose,
    validUntil: new Date(at.getTime() + 60_000).toISOString(),
    paths: ["allowed.ts"],
    pythonDigest: "1".repeat(64),
    runtimeDigest: "2".repeat(64),
    sitePackages: file("packages"),
    embedding: {
      graph: file("model.onnx"),
      graphDigest: "3".repeat(64),
      tokenizer: file("tokenizer.json"),
      tokenizerDigest: "4".repeat(64),
      maxTokens: 64,
      output: "result",
      pooling: "sentence",
      dimensions: 8,
    },
  };
  const record = (data: unknown) => writeFileSync(approved, JSON.stringify(data), { mode: 0o600 });
  record(profile);
  assert.deepEqual([...localRetrieval(approved, project, scope, "dense").paths], ["allowed.ts"]);
  assert.throws(() => localRetrieval(approved, project, scope, "rerank-10"), /invalid.*approval/);
  assert.throws(
    () => localRetrieval(approved, { ...project, classification: "public" }, scope, "dense"),
    /scope_refused/,
  );
  for (const invalid of [
    { ...profile, repositoryId: 42 },
    { ...profile, revision: "b".repeat(40) },
    { ...profile, purpose: "training" },
    { ...profile, paths: ["../allowed.ts"] },
    { ...profile, validUntil: new Date(at.getTime() - 60_000).toISOString() },
  ]) {
    record(invalid);
    assert.throws(() => localRetrieval(approved, project, scope, "dense"), /scope_refused/);
  }
  record(profile);
  const granted = localRetrieval(approved, project, scope, "dense");
  record({ ...profile, paths: ["different.ts"] });
  assert.throws(() => granted.run({}), /approval_changed/);
});
