import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { GraphStore, importArchive } from "../../../packages/repo-graph/src/index.ts";
import { architecture, compareArchitecture } from "../src/architecture.ts";

const old = {
  "wrangler.toml":
    'name = "gallery"\nmain = "workers/site.ts"\n[triggers]\ncrons = ["0 * * * *"]\n[[d1_databases]]\nbinding = "ORIGINAL_DB"\ndatabase_id = "synthetic-store"\n',
  "workers/site.ts": "const app = new Hono();\napp.get('/piece', auth, render);\n",
  "app/astro.config.mjs":
    'export default defineConfig({ outDir: "site/_site", output: "server", adapter: cloudflare() });\n',
  "contracts/deployments/8453.json": '{"chainId":8453,"contracts":{}}\n',
  "README.md": "The release calls .github/workflows/release.yml.\n",
};
const project = {
  repositoryId: 50,
  repository: "synthetic/platform",
  namespace: "product-fixture",
  classification: "public" as const,
};
function install(store: GraphStore, input: Record<string, string>, revision: string) {
  const pin = { id: project.repositoryId, repository: project.repository, revision };
  const files = Object.entries(input).map(([path, source]) => {
    const size = Buffer.byteLength(source);
    return {
      path,
      source,
      size,
      blob: createHash("sha1").update(`blob ${size}\0`).update(source).digest("hex"),
    };
  });
  store.indexProject(
    project,
    importArchive({ ...pin, at: "2026-03-01T00:00:00.000Z", files }, pin),
  );
  return architecture(store, project, revision);
}

test("source diagrams compare binding, route, schedule and build changes with exact provenance", (t) => {
  const store = new GraphStore(":memory:");
  t.after(() => store.close());
  const first = install(store, old, "a".repeat(40));
  assert.equal(first.production, "unknown");
  assert.equal(first.registryVerification, "unverified");
  assert.equal(first.documented[0]?.state, "unknown-in-this-selection");
  assert.ok(
    first.items.every(
      ({ citation }) =>
        citation.origin.kind === "git" && citation.origin.subject.revision === first.revision,
    ),
  );
  const later = install(
    store,
    {
      ...old,
      "wrangler.toml": old["wrangler.toml"]
        .replace("ORIGINAL_DB", "REPLACED_DB")
        .replace("0 *", "5 *"),
      "workers/site.ts": old["workers/site.ts"].replace("/piece", "/edition"),
      "app/astro.config.mjs": old["app/astro.config.mjs"].replace("site/_site", "dist/public"),
    },
    "b".repeat(40),
  );
  const drift = compareArchitecture(first, later);
  for (const component of ["worker_cron", "worker_binding", "route", "output_path"]) {
    assert.ok(
      drift.some((entry) => entry.includes(component)),
      component,
    );
  }
  assert.throws(
    () => compareArchitecture(first, { ...later, repositoryId: 51 }),
    /repository identity/,
  );
});
