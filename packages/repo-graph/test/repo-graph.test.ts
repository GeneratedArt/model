import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, describe, it } from "node:test";
import { sha256, sliceLines, validateRecord, verifyContent } from "@generatedart/contracts";
import {
  admit,
  analyse,
  extract,
  graphDigest,
  GraphStore,
  impact,
  openSnapshot,
  passages,
  resolveRevision,
  type Graph,
  type GraphEdge,
} from "../src/index.ts";
import { PLATFORM, SyntheticRepo } from "./synthetic-repo.ts";

const repos: SyntheticRepo[] = [];
function fresh(files: Record<string, string> = PLATFORM): { repo: SyntheticRepo; sha: string } {
  const repo = new SyntheticRepo();
  repos.push(repo);
  return { repo, sha: repo.write(files).commit("base") };
}
after(() => {
  for (const repo of repos) repo.dispose();
});

function indexed(repo: SyntheticRepo, sha: string, store = new GraphStore(":memory:")): Graph {
  store.index("syn", openSnapshot(repo.dir, sha));
  return store.graph("syn", sha);
}
function edge(graph: Graph, kind: string, from: RegExp, to: RegExp): GraphEdge {
  const found = graph.edges.find((e) => e.kind === kind && from.test(e.from) && to.test(e.to));
  assert.ok(found, `expected a ${kind} edge ${from.source} -> ${to.source}`);
  return found;
}

describe("graph", () => {
  const { repo, sha } = fresh();
  const graph = indexed(repo, sha);

  it("traces a mounted route through its queue to the consumer", () => {
    const send = edge(graph, "produces", /POST \/pieces\/:slug\/preview/, /queue#syn-jobs/);
    assert.deepEqual([send.path, send.start], ["workers/api/src/pieces.ts", 6]);
    const consume = edge(graph, "consumes", /default\.queue/, /queue#syn-jobs/);
    assert.equal(consume.note, "max_retries=2 dlq=syn-dlq");
    edge(graph, "guards", /POST \/pieces/, /guard\.ts#requireUser/);
    edge(graph, "writes", /POST \/pieces/, /#pieces$/);
  });

  it("links a contract event to the code that indexes it, and a Foundry test to its target", () => {
    edge(graph, "indexes", /indexer/, /Piece\.Transfer/);
    edge(graph, "tests", /PieceTest\.test_mint/, /Piece\.mint/);
  });

  it("reports an event whose indexed parameters differ instead of linking it", () => {
    const changed = fresh({
      ...PLATFORM,
      "contracts/src/Piece.sol": PLATFORM["contracts/src/Piece.sol"]!.replace(
        "uint256 indexed tokenId",
        "uint256 tokenId",
      ),
    });
    const found = edge(indexed(changed.repo, changed.sha), "indexes", /indexer/, /unresolved/);
    assert.equal(found.resolution, "unresolved");
    assert.match(found.note, /signature differs/);
  });

  it("never resolves a name across namespaces", () => {
    const store = new GraphStore(":memory:");
    store.index("platform", openSnapshot(repo.dir, sha));
    const lone = fresh({ "a.ts": 'import { requireUser } from "./guard";\nrequireUser();\n' });
    store.index("syn", openSnapshot(lone.repo.dir, lone.sha));
    const result = store.graph("syn", lone.sha);
    assert.equal(edge(result, "imports", /a\.ts/, /unresolved/).resolution, "unresolved");
    assert.ok([...result.nodes.keys()].every((id) => id.startsWith("syn:")));
    assert.throws(() => impact(result, store.graph("platform", sha)), /namespaces/);
  });

  it("keeps an unknown queue binding as an explicit unresolved edge", () => {
    const { repo: r, sha: s } = fresh({
      ...PLATFORM,
      "workers/api/src/pieces.ts": PLATFORM["workers/api/src/pieces.ts"]!.replace(
        "env.JOBS",
        "env.OTHER",
      ),
    });
    assert.equal(edge(indexed(r, s), "produces", /preview/, /unresolved/).resolution, "unresolved");
  });
});

describe("incremental indexing", () => {
  it("matches a clean index across rename, deletion, generated files and dynamic dispatch", () => {
    const { repo, sha } = fresh();
    const incremental = new GraphStore(":memory:");
    incremental.index("syn", openSnapshot(repo.dir, sha));
    const steps: [string, () => void][] = [
      [
        "rename",
        () => {
          repo.git("mv", "workers/api/src/guard.ts", "workers/api/src/auth.ts");
          repo.write({
            "workers/api/src/pieces.ts": PLATFORM["workers/api/src/pieces.ts"]!.replace(
              "./guard",
              "./auth",
            ),
          });
        },
      ],
      [
        "deleted route",
        () =>
          repo.write({
            "workers/api/src/pieces.ts":
              'import { Hono } from "hono";\nexport const pieceRoutes = new Hono();\n',
          }),
      ],
      [
        "generated asset",
        () =>
          repo.write({
            "dist/app.js": "export const generated = 1;\n",
            "site/assets/js/lib.min.js": "var a=1",
          }),
      ],
      [
        "dynamic dispatch",
        () =>
          repo.write({
            "workers/api/src/dynamic.ts":
              'const job = { type: "x" };\nexport const run = (env: any) => env.JOBS.send(job);\n',
          }),
      ],
    ];
    for (const [name, change] of steps) {
      change();
      const next = repo.commit(name);
      const report = incremental.index("syn", openSnapshot(repo.dir, next));
      const clean = new GraphStore(":memory:").index("syn", openSnapshot(repo.dir, next));
      assert.equal(report.graphDigest, clean.graphDigest, name);
      assert.ok(report.extracted <= 2, `${name} re-read ${report.extracted} files`);
      assert.equal(clean.reused, 0);
    }
    const last = incremental.graph("syn", resolveRevision(repo.dir, "HEAD"));
    assert.ok(![...last.nodes.values()].some((n) => n.path.startsWith("dist/")));
    assert.match(edge(last, "produces", /dynamic/, /syn-jobs/).note, /\(dynamic\)/);
  });

  it("reports the consumer as affected when only the producer changed", () => {
    const { repo, sha } = fresh();
    const store = new GraphStore(":memory:");
    const before = indexed(repo, sha, store);
    repo.write({
      "workers/api/src/pieces.ts": PLATFORM["workers/api/src/pieces.ts"]!.replace(
        'type: "preview",',
        'type: "preview", cid: "x",',
      ),
    });
    const after = indexed(repo, repo.commit("send cid"), store);
    const result = impact(before, after);
    assert.ok(result.changed.some((id) => id.includes("POST /pieces/:slug/preview")));
    assert.ok(result.affected.some((id) => id.includes("workers/shot/src/index.ts#default.queue")));
    assert.ok(!result.affected.some((id) => id.includes("Piece.sol")));
  });

  it("returns the stored graph unchanged and indexes a revision once", () => {
    const { repo, sha } = fresh();
    const store = new GraphStore(":memory:");
    const first = store.index("syn", openSnapshot(repo.dir, sha));
    assert.deepEqual(store.index("syn", openSnapshot(repo.dir, sha)), first);
    assert.equal(graphDigest(store.graph("syn", sha)), first.graphDigest);
  });
});

describe("safety", () => {
  it("does not run hooks, filters or scripts from the target repository", () => {
    const { repo } = fresh();
    const marker = `${repo.dir}/executed`;
    repo.write({
      ".gitattributes": "*.ts filter=evil\n",
      "package.json": JSON.stringify({ name: "x", scripts: { postinstall: `touch ${marker}` } }),
      "evil.ts": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`,
    });
    const sha = repo.commit("hostile");
    repo.git("config", "filter.evil.smudge", `touch ${marker}`);
    repo.git("config", "core.fsmonitor", `touch ${marker}`);
    indexed(repo, sha);
    assert.equal(existsSync(marker), false);
  });

  it("excludes secrets, pasted logs and vendored code, and says why", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const { repo, sha } = fresh({
      "attached_assets/log.ts": "export {}",
      "leak.ts": `const t = "${token}";\n`,
      ".env.ts": "x",
      "ok.ts": "export const a = 1;\n",
    });
    const store = new GraphStore(":memory:");
    const report = store.index("syn", openSnapshot(repo.dir, sha));
    assert.equal(report.files, 1);
    assert.deepEqual(
      store.exclusions("syn", sha).map((e) => [e.path, e.reason]),
      [
        [".env.ts", "credential-like file name"],
        ["attached_assets/log.ts", "pasted logs and prompts"],
        ["leak.ts", "contains a credential-like value"],
      ],
    );
    assert.ok(!JSON.stringify([...store.graph("syn", sha).nodes.values()]).includes(token));
    assert.equal(admit("big.ts", 10_000_000).admitted, false);
  });

  it("accepts only a full commit SHA and rejects option-like refs", () => {
    const { repo } = fresh();
    assert.throws(() => openSnapshot(repo.dir, "HEAD"), /full 40-character/);
    assert.throws(() => resolveRevision(repo.dir, "--upload-pack=x"), /invalid ref/);
  });
});

describe("citations", () => {
  it("produces a sealed record that verifies against the exact bytes", () => {
    const crlf = "const a = 1;\r\nconst b = 2;\r\n";
    const { repo, sha } = fresh({ "a.ts": crlf });
    const store = new GraphStore(":memory:");
    store.index("syn", openSnapshot(repo.dir, sha));
    const project = { namespace: "syn", repositoryId: 1, repository: "synthetic/example" };
    const options = {
      policyVersion: "policy-0",
      createdAt: "2026-01-01T00:00:00.000Z",
      producer: "repo-graph",
      evidenceClass: "synthetic",
    } as const;
    const source = store.cite(project, sha, { path: "a.ts", start: 2, end: 2 }, options);
    validateRecord(source);
    verifyContent(source, sliceLines(Buffer.from(crlf), 2, 2));
    assert.equal(source.content.digest, sha256("const b = 2;\r\n"));
    assert.throws(
      () => store.cite(project, sha, { path: "a.ts", start: 9, end: 9 }, options),
      /outside the file/,
    );
    assert.throws(
      () => store.cite(project, sha, { path: "gone.ts", start: 1, end: 1 }, options),
      /not in the indexed revision/,
    );
  });

  it("covers every non-blank line of a file with passages", () => {
    const source = PLATFORM["workers/shot/src/index.ts"]!;
    const covered = new Set<number>();
    for (const p of passages("x.ts", source, extract("x.ts", source))) {
      for (let line = p.start; line <= p.end; line += 1) covered.add(line);
    }
    source.split("\n").forEach((line, i) => {
      if (line.trim() !== "") assert.ok(covered.has(i + 1), `line ${i + 1} is not covered`);
    });
  });
});

describe("compatibility findings", () => {
  function ids(files: Record<string, string>): string[] {
    const { repo, sha } = fresh(files);
    const store = new GraphStore(":memory:");
    store.index("syn", openSnapshot(repo.dir, sha));
    return analyse(store.graph("syn", sha), store.files("syn", sha)).map((f) => f.id);
  }

  it("finds an optional field that the consumer throws without", () => {
    const found = ids(PLATFORM);
    assert.ok(found.includes("queue.guarded-field.syn-jobs.preview.cid"));
    assert.ok(found.includes("queue.no-producer.syn-jobs.mint"));
    assert.ok(found.includes("config.env-bindings.syn-api.production"));
  });

  it("clears the finding once the producer sends the field", () => {
    const fixed = ids({
      ...PLATFORM,
      "workers/api/src/pieces.ts": PLATFORM["workers/api/src/pieces.ts"]!.replace(
        'type: "preview",',
        'type: "preview", cid: "x",',
      ),
    });
    assert.ok(!fixed.some((id) => id.startsWith("queue.guarded-field")));
  });

  it("does not claim a missing field when the payload is spread", () => {
    const spread = ids({
      ...PLATFORM,
      "workers/api/src/pieces.ts": PLATFORM["workers/api/src/pieces.ts"]!.replace(
        'type: "preview",',
        'type: "preview", ...extra,',
      ),
    });
    assert.ok(!spread.some((id) => id.startsWith("queue.guarded-field")));
  });

  it("finds a shell string that breaks out of its workflow block", () => {
    const broken = `name: release
on: push
jobs:
  a:
    runs-on: x
    steps:
      - run: |
          echo "first
second: \${{ github.sha }}"
`;
    const path = "templates/t/.github/workflows/release.yml";
    assert.ok(ids({ [path]: broken }).includes(`workflow.invalid.${path}`));
    assert.deepEqual(ids({ [path]: broken.replace("\nsecond", "\n          second") }), []);
  });

  it("finds a script constant that hides the library function it calls", () => {
    const found = ids({
      "sketch.js": "const stroke = 1;\nfunction draw() {\n  stroke(stroke);\n  $ga.preview();\n}\n",
    });
    assert.deepEqual(found, ["script.shadowed-call.sketch.js.stroke"]);
    assert.deepEqual(
      ids({ "sketch.js": "const ink = 1;\nfunction draw() {\n  stroke(ink);\n}\n" }),
      [],
    );
  });
});
