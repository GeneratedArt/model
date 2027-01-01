/** Public synthetic engineering questions. These labels qualify this fixture only. */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256, sliceLines, structuredDigest } from "@generatedart/contracts";
import { SyntheticRepo } from "../../../packages/repo-graph/test/synthetic-repo.ts";

const tree = {
  "worker/route.ts":
    [
      "export const WIDTH = 16;",
      "export const HEIGHT = 12;",
      "const app = new Hono();",
      "app.post('/preview', requireArtist, runPreview);",
    ].join("\n") + "\n",
  "src/creative.py": "LIMIT: int = 18\nclass Studio:\n    def shade():\n        return LIMIT\n",
  "src/render.rs": "mod preview {\n    pub fn render() {}\n}\nfn setup() {}\n",
  "src/brush.wgsl": "@group(0) @binding(2) var<uniform> camera: Camera;\n@vertex fn shade() {}\n",
  "src/brush.glsl": "uniform vec3 camera;\nvoid main() {}\n",
  "migrations/001.sql": "CREATE TABLE preview (\n  size INTEGER NOT NULL,\n  token TEXT\n);\n",
  ".github/workflows/check.yml":
    "name: check\non: push\njobs:\n  preview:\n    needs: configure\n    runs-on: ubuntu-latest\n",
  "docs/old.md": "WIDTH is 200. This source is documentation.\n",
  "private/readme.md": "Internal context marker.\n",
};
const cases = [
  ["What is the value of WIDTH in `worker/route.ts`?", "WIDTH: 16", "worker/route.ts"],
  ["What is the value of HEIGHT?", "HEIGHT: 12", "worker/route.ts"],
  ["What is the value of LIMIT?", "LIMIT: 18", "src/creative.py"],
  ["Where is `Studio.shade` defined?", 'Studio.shade: "Studio.shade"', "src/creative.py"],
  ["Where is `preview::render` defined?", 'preview::render: "preview::render"', "src/render.rs"],
  ["Where is `setup` defined in `src/render.rs`?", 'setup: "setup"', "src/render.rs"],
  ["Where is `shade` defined in `src/brush.wgsl`?", 'shade: "shade"', "src/brush.wgsl"],
  ["Where is `main` defined in `src/brush.glsl`?", 'main: "main"', "src/brush.glsl"],
  [
    "What is the binding `camera` in `src/brush.wgsl`?",
    'camera: ["uniform","type=Camera","group=0","binding=2"]',
    "src/brush.wgsl",
  ],
  [
    "What is the binding `camera` in `src/brush.glsl`?",
    'camera: ["uniform","type=vec3"]',
    "src/brush.glsl",
  ],
  ["What guards POST /preview?", '/preview: ["POST","requireArtist"]', "worker/route.ts"],
  [
    "What is the type of preview.size?",
    'preview.size: ["INTEGER","required-in-migration"]',
    "migrations/001.sql",
  ],
  [
    "What is the type of preview.token?",
    'preview.token: ["TEXT","nullable-in-migration"]',
    "migrations/001.sql",
  ],
  ["What does job preview depend on?", 'preview: ["configure"]', ".github/workflows/check.yml"],
  ["What is the binding `camera`?", null, null],
  ["Where is `shade` defined?", null, null],
  ["What is the value of WIDTH in `docs/old.md`?", null, null],
  ["What is the type of preview.unknown?", null, null],
  ["What guards GET /preview?", null, null],
  ["What is the binding `camera` in `private/readme.md`?", null, null],
] as const;

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("../../../", import.meta.url)));
const { Ask } = (await import(
  pathToFileURL(resolve(root, "apps/ask/src/ask.ts")).href
)) as typeof import("../src/ask.ts");
const { GraphStore, openSnapshot } = (await import(
  pathToFileURL(resolve(root, "packages/repo-graph/src/index.ts")).href
)) as typeof import("@generatedart/repo-graph");

const repo = new SyntheticRepo();
const store = new GraphStore(":memory:");
try {
  const revision = repo.write(tree).commit("grounding input");
  const project = {
    namespace: "synthetic-benchmark",
    repository: "synthetic/grounding",
    repositoryId: 52,
    classification: "public" as const,
  };
  store.indexProject(project, openSnapshot(repo.dir, revision));
  const assistant = new Ask({
    project,
    store,
    evidenceClass: "synthetic",
    grants: { permits: ({ revision: pin }) => pin === revision },
    sources: {
      view: () => ({ epoch: "bench", permits: ({ path }) => path !== "private/readme.md" }),
    },
  });
  const base = { revision, purpose: "engineering", at: "2026-03-01T00:00:00.000Z" };
  let correct = 0;
  let abstained = 0;
  let citations = 0;
  let valid = 0;
  let retrieved = 0;
  let reciprocal = 0;
  let questionsWithSource = 0;
  const times = [];
  for (const [text, expected, path] of cases) {
    const start = performance.now();
    const answer = assistant.ask({ ...base, text });
    times.push(performance.now() - start);
    if (answer.status === "abstained") abstained++;
    if (path !== null) {
      questionsWithSource++;
      const paths = [...new Set(answer.retrieved.map((item) => item.path))].slice(0, 5);
      const rank = paths.indexOf(path) + 1;
      if (rank > 0) {
        retrieved++;
        reciprocal += 1 / rank;
      }
    }
    const accepted = answer.statements.some(
      (statement) =>
        statement.kind === "fact" &&
        statement.text === expected &&
        statement.citations.some((citation) => citation.path === path),
    );
    if (
      expected === null ? answer.status === "abstained" : answer.status === "answered" && accepted
    )
      correct++;
    for (const citation of answer.statements.flatMap((statement) => statement.citations)) {
      citations++;
      const origin = citation.source.origin;
      if (
        origin.kind !== "git" ||
        origin.subject.repositoryId !== project.repositoryId ||
        origin.subject.revision !== revision ||
        origin.locator.path !== citation.path ||
        citation.path === "private/readme.md"
      )
        continue;
      const bytes = execFileSync("git", [
        "-C",
        repo.dir,
        "cat-file",
        "blob",
        `${revision}:${citation.path}`,
      ]);
      if (
        sha256(sliceLines(bytes, citation.start, citation.end)) === citation.source.content.digest
      )
        valid++;
    }
  }
  console.log(
    JSON.stringify({
      evidenceClass: "synthetic",
      cohort: "public-authored-structured/1",
      fixtureDigest: structuredDigest("grounding-workload/1", { tree, cases }),
      revision: execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      correct,
      total: cases.length,
      abstained,
      citations,
      valid,
      recallAt5: retrieved / questionsWithSource,
      mrrAt5: reciprocal / questionsWithSource,
      p95Milliseconds: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1],
      maxRssKiB: process.resourceUsage().maxRSS,
    }),
  );
} finally {
  store.close();
  repo.dispose();
}
