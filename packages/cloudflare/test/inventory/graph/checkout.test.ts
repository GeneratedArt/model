import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { buildGraph, readSource, snapshotFromGit } from "@generatedart/cloudflare/inventory/graph";
import { files } from "./support.ts";

it("reads the committed files of one revision and not the working tree", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "inventory-"));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const identity = [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.test",
    "-c",
    "commit.gpgsign=false",
  ];
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", folder, ...identity, ...args], { encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  };
  git("init", "-q");
  for (const { path, text } of files()) write(path, text);
  write(".dev.vars", "TOKEN=canary-private-value");
  write("README.md", "not configuration");
  git("add", "-A");
  git("commit", "-qm", "one");
  const revision = git("rev-parse", "HEAD");
  write("workers/api/wrangler.toml", 'name = "changed"');

  const source = snapshotFromGit(folder, "Example/website", revision, null);
  assert.deepEqual(
    source.files.map((f) => f.path).sort(),
    files()
      .map((f) => f.path)
      .sort(),
  );
  assert.ok(!JSON.stringify(source).includes("canary"));
  const options = { environment: "development", now: 0, maxAgeMs: 0 } as const;
  const graph = buildGraph(readSource(source), options);
  assert.equal(graph.evidenceClass, "observed");
  assert.ok(graph.nodes.some((n) => n.key === "~/worker/demo-api"));
  assert.throws(() => snapshotFromGit(folder, "Example/website", "HEAD", null), TypeError);
});
