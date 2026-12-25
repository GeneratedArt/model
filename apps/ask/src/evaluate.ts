import type { Answer, Ask } from "./ask.ts";
import { VARIANTS, type Variant } from "./retrieve.ts";

export interface Case {
  readonly id: string;
  readonly question: string;
  readonly kind: "single" | "multi" | "unanswerable";
  readonly gold: readonly { readonly path: string; readonly start: number; readonly end: number }[];
  /** Text a correct answer has to contain. */
  readonly mustMention: readonly string[];
}

export interface Scores {
  /** Share of the needed locations found in the first five passages. */
  readonly recallAt5: number;
  readonly reciprocalRank: number;
  /** Share of answers whose cited bytes match the revision. */
  readonly citationsResolve: number;
  /** Share of answerable questions that cite at least one needed location. */
  readonly citesGold: number;
  /** Share of answerable questions that cite every needed location. */
  readonly citesAllGold: number;
  /** Share of citations that point at a needed location. */
  readonly citationPrecision: number;
  /** Share of answerable questions whose answer contains every expected string. */
  readonly mentions: number;
  /** Share of unanswerable questions not answered as if they could be. */
  readonly abstainsWhenItShould: number;
  readonly abstainsWrongly: number;
  readonly p95Ms: number;
}

export interface Report {
  readonly cases: { readonly answerable: number; readonly unanswerable: number };
  readonly variants: Readonly<Record<Variant, Scores>>;
  readonly misses: Readonly<Record<Variant, readonly string[]>>;
}

type Span = { readonly path: string; readonly start: number; readonly end: number };
const meets = (a: Span, b: Span): boolean =>
  a.path === b.path && a.start <= b.end && a.end >= b.start;
const mean = (xs: readonly number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
const share = (xs: readonly boolean[]): number => mean(xs.map(Number));
const round = (x: number): number => Math.round(x * 1000) / 1000;

/** Scores every variant on the same questions. Automatic checks do not replace a reader. */
export function evaluate(
  ask: Ask,
  cases: readonly Case[],
  at: { revision: string; purpose: string; at: string },
  clock: () => number,
): Report {
  const answerable = cases.filter((c) => c.kind !== "unanswerable");
  const variants = {} as Record<Variant, Scores>;
  const misses = {} as Record<Variant, string[]>;
  // The first question also builds the index, which is not query latency.
  ask.search({ ...at, text: "warm up" });
  for (const variant of VARIANTS) {
    const times: number[] = [];
    const answers = new Map<string, Answer>();
    for (const c of cases) {
      const started = clock();
      answers.set(c.id, ask.ask({ ...at, text: c.question, variant }));
      times.push(clock() - started);
    }
    const got = answerable.map((c) => {
      const top = ask.search({ ...at, text: c.question, variant }, 10).map((r) => r.passage);
      const answer = answers.get(c.id);
      const cited = answer?.statements.flatMap((s) => s.citations) ?? [];
      const text = answer?.statements.map((s) => s.text).join("\n") ?? "";
      const first = top.findIndex((p) => c.gold.some((g) => meets(p, g)));
      return {
        id: c.id,
        recall: share(c.gold.map((g) => top.slice(0, 5).some((p) => meets(p, g)))),
        rank: first < 0 ? 0 : 1 / (first + 1),
        some: c.gold.some((g) => cited.some((x) => meets(x, g))),
        precision: share(cited.map((x) => c.gold.some((g) => meets(x, g)))),
        all: c.gold.every((g) => cited.some((x) => meets(x, g))),
        mentions: c.mustMention.every((m) => text.includes(m)),
        abstained: answer?.status !== "answered",
      };
    });
    const declined = cases
      .filter((c) => c.kind === "unanswerable")
      .map((c) => ({ id: c.id, ok: answers.get(c.id)?.status !== "answered" }));
    times.sort((a, b) => a - b);
    variants[variant] = {
      recallAt5: round(mean(got.map((g) => g.recall))),
      reciprocalRank: round(mean(got.map((g) => g.rank))),
      citationsResolve: round(share([...answers.values()].map((a) => ask.verify(a)))),
      citesGold: round(share(got.map((g) => g.some))),
      citesAllGold: round(share(got.map((g) => g.all))),
      citationPrecision: round(mean(got.map((g) => g.precision))),
      mentions: round(share(got.map((g) => g.mentions))),
      abstainsWhenItShould: round(share(declined.map((d) => d.ok))),
      abstainsWrongly: round(share(got.map((g) => g.abstained))),
      p95Ms: round(times[Math.max(0, Math.ceil(times.length * 0.95) - 1)] ?? 0),
    };
    misses[variant] = [
      ...got.filter((g) => !g.some || !g.mentions).map((g) => g.id),
      ...declined.filter((d) => !d.ok).map((d) => d.id),
    ];
  }
  return {
    cases: { answerable: answerable.length, unanswerable: cases.length - answerable.length },
    variants,
    misses,
  };
}
