import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { GraphStore, importArchive, readGitHubArchive, type GitHubReadPort } from "../src/index.ts";

const src = "def points():\n    return 12\n";
const blob = createHash("sha1")
  .update(`blob ${Buffer.byteLength(src)}\0`)
  .update(src)
  .digest("hex");
const pin = { id: 700, repository: "synthetic/platform", revision: "a".repeat(40) };
const entry = { path: "art/shapes.py", blob, size: Buffer.byteLength(src), kind: "file" as const };
const project = {
  namespace: "platform-syn",
  repositoryId: pin.id,
  repository: pin.repository,
  classification: "private" as const,
};

test("read-only ingress checks repo identity, immutable blobs, selection and deny before fetching", async () => {
  const calls: string[] = [];
  const port: GitHubReadPort = {
    repository: () => Promise.resolve({ id: pin.id, repository: pin.repository }),
    tree: () =>
      Promise.resolve({
        revision: pin.revision,
        committedAt: "2026-03-01T00:00:00.000Z",
        truncated: false,
        entries: [
          entry,
          { ...entry, path: "private/notes.py" },
          { ...entry, path: "target/cache.py" },
          { ...entry, path: "embedded.py", kind: "symlink" },
        ],
      }),
    blob: (_pin, value) => {
      calls.push(value);
      return Promise.resolve(src);
    },
  };
  const arc = await readGitHubArchive(port, pin, (path) => !path.startsWith("private/"));
  assert.equal(arc.files.length, 1);
  assert.deepEqual(calls, [blob]);
  const index = new GraphStore(":memory:");
  try {
    index.indexProject(project, importArchive(arc, pin));
    assert.equal(index.graph(project.namespace, pin.revision).nodes.size, 2);
    assert.throws(() => index.assertProject({ ...project, repositoryId: 701 }), /identity/);
    assert.throws(
      () => importArchive({ ...arc, files: [{ ...arc.files[0], source: "tampered" }] }, pin),
      /integrity/,
    );
    await assert.rejects(
      () =>
        readGitHubArchive(
          { ...port, blob: () => Promise.reject(new Error("denied")) },
          pin,
          () => true,
        ),
      /denied/,
    );
    await assert.rejects(
      () =>
        readGitHubArchive(
          { ...port, repository: () => Promise.resolve({ ...pin, id: 701 }) },
          pin,
          () => true,
        ),
      /identity/,
    );
  } finally {
    index.close();
  }
});

test("admission fails closed for truncated trees and a stale full revision", async () => {
  const port: GitHubReadPort = {
    repository: () => Promise.resolve(pin),
    tree: () =>
      Promise.resolve({
        revision: pin.revision,
        committedAt: "2026-03-01T00:00:00.000Z",
        truncated: true,
        entries: [entry],
      }),
    blob: () => assert.fail("a partial tree was read"),
  };
  await assert.rejects(
    () => readGitHubArchive(port, pin, () => true),
    /incomplete_repository_tree/,
  );
  await assert.rejects(
    () => readGitHubArchive(port, { ...pin, revision: "main" }, () => true),
    /invalid_repository_pin/,
  );
});
