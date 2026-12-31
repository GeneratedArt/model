import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { discover } from "../src/discovery.ts";
import { CONCEPTS, fixture } from "./fixtures.ts";

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const dcg = (labels: number[]) =>
  labels.reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);

for (const size of [100, 1_000]) {
  const f = fixture(size);
  const byId = new Map(f.candidates.map((candidate) => [candidate.id, candidate]));
  const digest = structuredDigest("artist-discovery-fixtures/1", {
    candidates: f.candidates,
    judgements: CONCEPTS.map((query) => ({
      text: query.text,
      labels: f.candidates.map(query.label),
    })),
  });
  const comparisons = [];
  for (const diversify of [false, true]) {
    const times = [];
    const metrics = [];
    for (const query of CONCEPTS) {
      const start = performance.now();
      const { results } = discover(
        f.candidates,
        { ...f.usage, text: query.text, diversify },
        f.authority,
      );
      times.push(performance.now() - start);
      const found = results.map(({ release }) => byId.get(release)!);
      const ideal = f.candidates.map(query.label).sort((a, b) => b - a);
      metrics.push({
        recall:
          found.filter((candidate) => query.label(candidate) > 0).length /
          ideal.filter((grade) => grade > 0).length,
        ndcg: dcg(found.map(query.label)) / dcg(ideal.slice(0, 5)),
        diversity: new Set(found.map((candidate) => candidate.artist)).size,
      });
    }
    comparisons.push({
      diversify,
      queries: metrics.length,
      recallAt5: mean(metrics.map(({ recall }) => recall)),
      ndcgAt5: mean(metrics.map(({ ndcg }) => ndcg)),
      meanArtistsAt5: mean(metrics.map(({ diversity }) => diversity)),
      p95Milliseconds: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1],
    });
  }
  process.stdout.write(
    JSON.stringify({
      size,
      digest,
      evidenceClass: "synthetic",
      fixtureJudgements: "authored",
      learnedRanking: "unavailable",
      comparisons,
    }) + "\n",
  );
}
