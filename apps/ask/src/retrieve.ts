import { DatabaseSync } from "node:sqlite";
import type { Graph, Passage } from "@generatedart/repo-graph";
import { terms as readTerms, words, type Term } from "./words.ts";

export const VARIANTS = ["lexical", "graph", "vector", "rerank", "hybrid"] as const;
export type Variant = (typeof VARIANTS)[number];

/** Chosen on the development questions, where it beat `hybrid` at a lower cost. */
export const DEFAULT_VARIANT: Variant = "rerank";

export interface Ranked {
  readonly passage: Passage;
  readonly score: number;
}

/**
 * How much a kind of file counts. Code and configuration decide behaviour, prose describes it, and
 * page markup mentions every topic without settling any. Asking for a kind restores it.
 */
function kindWeight(path: string, question: string): number {
  if (/\.(?:md|txt)$/i.test(path)) {
    return /\b(?:doc\w*|readme|architecture|guide|instructions?|describe\w*|says?|states?)\b/i.test(
      question,
    )
      ? 1.1
      : 0.65;
  }
  if (/\.html$/i.test(path)) {
    return /\b(?:page|site|jekyll|layout|html|navigation|menu)\b/i.test(question) ? 0.9 : 0.65;
  }
  if (/(?:^|\/)(?:_\w+\/[^/]+\.\w+|seed[^/]*|package\.json|assets\/.*)$/i.test(path)) {
    return /_layouts|_includes/.test(path) ? 0.9 : 0.6;
  }
  if (/(?:^|\/)tests?\//i.test(path)) return /\btest\w*\b/i.test(question) ? 1.15 : 0.8;
  return 1;
}

/** Imports and file headers name many things and decide none. */
function preamble(p: Passage): boolean {
  if (!/\.(?:[mc]?[jt]sx?|astro|sol)$/.test(p.path)) return false;
  const lines = p.text.split("\n").filter((l) => l.trim() !== "");
  const idle = lines.filter((l) => /^\s*(?:import\b|\/\/|\/?\*|pragma\b|#!)/.test(l));
  return idle.length * 2 > lines.length;
}

const DIMENSIONS = 1024;
const POOL = 40;

function bucket(term: string): number {
  let h = 2166136261;
  for (let i = 0; i < term.length; i += 1) h = Math.imul(h ^ term.charCodeAt(i), 16777619);
  return (h >>> 0) % DIMENSIONS;
}

function grams(tokens: readonly string[]): string[] {
  return tokens.flatMap((t) => {
    const padded = `<${t}>`;
    const out = [t];
    for (let i = 0; i + 3 <= padded.length; i += 1) out.push(padded.slice(i, i + 3));
    return out;
  });
}

/** What an embedding of a passage is made from. */
export const describe = (p: Passage): string => `${p.path} ${p.label}\n${p.text}`;

/**
 * Search over the passages of one project at one revision. Nothing from another project or
 * revision is ever loaded, so no ranking can return it.
 */
/** Turns text into a vector. Return null for text that was not prepared. */
export type Embed = (text: string) => Float32Array | null;

export class Retriever {
  readonly passages: readonly Passage[];
  readonly #db = new DatabaseSync(":memory:");
  readonly #tokens: { body: Set<string>; label: Set<string>; path: Set<string>; list: string[] }[];
  readonly #frequency = new Map<string, number>();
  readonly #vectors: Float32Array[];
  readonly #embed: Embed | null;
  readonly #neighbours: Map<number, Set<number>>;

  constructor(passages: readonly Passage[], graph: Graph, embed: Embed | null = null) {
    this.passages = passages;
    this.#embed = embed;
    this.#tokens = passages.map((p) => {
      const list = words(p.text);
      return {
        list,
        body: new Set(list),
        label: new Set(words(p.label)),
        path: new Set(words(p.path)),
      };
    });
    for (const t of this.#tokens) {
      for (const w of new Set([...t.body, ...t.label, ...t.path])) {
        this.#frequency.set(w, (this.#frequency.get(w) ?? 0) + 1);
      }
    }
    this.#db.exec("CREATE VIRTUAL TABLE p USING fts5(path, label, body, detail = 'column')");
    this.#db.exec("BEGIN");
    const insert = this.#db.prepare("INSERT INTO p(rowid, path, label, body) VALUES (?, ?, ?, ?)");
    passages.forEach((p, i) => {
      insert.run(i + 1, words(p.path).join(" "), words(p.label).join(" "), words(p.text).join(" "));
    });
    this.#db.exec("COMMIT");
    this.#vectors = this.#tokens.map((t, i) => {
      const text = passages[i] === undefined ? "" : describe(passages[i]);
      return embed?.(text) ?? this.#vector([...t.list, ...t.label, ...t.path]);
    });
    this.#neighbours = this.#connect(graph);
  }

  close(): void {
    this.#db.close();
  }

  /** Rare words say more. A word absent from the project weighs the most. */
  weight(word: string): number {
    return Math.log(1 + (this.passages.length + 1) / ((this.#frequency.get(word) ?? 0) + 0.5));
  }
  knows(word: string): boolean {
    return this.#frequency.has(word);
  }

  #vector(tokens: readonly string[]): Float32Array {
    const v = new Float32Array(DIMENSIONS);
    const counts = new Map<string, number>();
    for (const g of grams(tokens)) counts.set(g, (counts.get(g) ?? 0) + 1);
    for (const [g, n] of counts) {
      const i = bucket(g);
      const whole = this.#frequency.has(g) ? this.weight(g) : 1;
      v[i] = (v[i] ?? 0) + (1 + Math.log(n)) * whole;
    }
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  }

  /** Passages joined by a call, queue, message, table or test edge. */
  #connect(graph: Graph): Map<number, Set<number>> {
    const byPath = new Map<string, number[]>();
    this.passages.forEach((p, i) => byPath.set(p.path, [...(byPath.get(p.path) ?? []), i]));
    const holding = (path: string, line: number): number | undefined =>
      (byPath.get(path) ?? [])
        .filter((i) => {
          const p = this.passages[i];
          return p !== undefined && p.start <= line && p.end >= line;
        })
        .sort((a, b) => this.#size(a) - this.#size(b))[0];
    const out = new Map<number, Set<number>>();
    const join = (a: number | undefined, b: number | undefined): void => {
      if (a === undefined || b === undefined || a === b) return;
      out.set(a, (out.get(a) ?? new Set()).add(b));
      out.set(b, (out.get(b) ?? new Set()).add(a));
    };
    const users = new Map<string, number[]>();
    for (const e of graph.edges) {
      if (/^(?:defines|imports|uses_layout|loads|embeds)$/.test(e.kind)) continue;
      if (e.resolution !== "resolved") continue;
      const here = holding(e.path, e.start);
      const target = graph.nodes.get(e.to);
      if (target !== undefined) join(here, holding(target.path, target.start));
      // A producer and a consumer meet at the queue they share.
      if (here !== undefined && /^(?:produces|consumes|emits|listens|assigns)$/.test(e.kind)) {
        for (const other of users.get(e.to) ?? []) join(here, other);
        users.set(e.to, [...(users.get(e.to) ?? []), here]);
      }
    }
    return out;
  }
  #size(i: number): number {
    const p = this.passages[i];
    return p === undefined ? Infinity : p.end - p.start;
  }

  #lexical(asked: readonly string[], related: readonly string[]): number[] {
    const run = (terms: readonly string[]): number[] =>
      terms.length === 0
        ? []
        : this.#db
            .prepare(
              `SELECT rowid AS id FROM p WHERE p MATCH ? ORDER BY bm25(p, 3, 4, 1), rowid LIMIT ${POOL}`,
            )
            .all(terms.map((t) => `"${t}"`).join(" OR "))
            .map((r) => Number(r["id"]) - 1);
    return related.length === 0
      ? run(asked)
      : fuse([
          [run(asked), 1],
          [run([...asked, ...related]), 0.6],
        ]);
  }

  #similar(question: string, terms: readonly string[]): number[] {
    const q = this.#embed?.(question) ?? this.#vector(terms);
    return this.#vectors
      .map((v, i) => ({ i, s: v.reduce((sum, x, k) => sum + x * (q[k] ?? 0), 0) }))
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .slice(0, POOL)
      .map((x) => x.i);
  }

  #expand(seeds: readonly number[]): number[] {
    const score = new Map<number, number>();
    seeds.slice(0, 8).forEach((s, rank) => {
      for (const n of this.#neighbours.get(s) ?? []) {
        score.set(n, (score.get(n) ?? 0) + 1 / (rank + 2));
      }
    });
    return [...score].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([i]) => i);
  }

  /** How much one term says, whether by its own name or a related one. */
  termWeight(t: Term): number {
    if (this.knows(t.word) || t.also.length === 0) return this.weight(t.word);
    const known = t.also.filter((w) => this.knows(w)).map((w) => this.weight(w));
    return known.length === 0 ? this.weight(t.word) : Math.max(...known);
  }
  understands(t: Term): boolean {
    return this.knows(t.word) || t.also.some((w) => this.knows(w));
  }

  /** Share of a set of words that covers the question, by weight. Unknown words are left out. */
  coverage(has: (word: string) => number, asked: readonly Term[]): number {
    let have = 0;
    let all = 0;
    for (const t of asked) {
      if (!this.understands(t)) continue;
      const weight = this.termWeight(t);
      all += weight;
      const own = has(t.word);
      have += weight * (own > 0 ? own : 0.6 * Math.max(0, ...t.also.map(has)));
    }
    return all === 0 ? 0 : have / all;
  }

  relevance(i: number, asked: readonly Term[], form: readonly string[] = []): number {
    const t = this.#tokens[i];
    if (t === undefined || asked.length === 0) return 0;
    const has = (w: string): number =>
      t.label.has(w) ? 1.15 : t.body.has(w) ? 1 : t.path.has(w) ? 0.8 : 0;
    let near = 0;
    for (let k = 0; k + 1 < asked.length; k += 1) {
      const a = asked[k]?.word ?? "";
      const b = asked[k + 1]?.word ?? "";
      if (!t.body.has(a) || !t.body.has(b)) continue;
      if (t.list.some((w, j) => w === a && t.list.slice(j + 1, j + 4).includes(b))) near += 1;
    }
    const hinted = form.some((w) => t.body.has(w)) ? 0.06 : 0;
    return this.coverage(has, asked) + 0.08 * Math.min(near, 3) + hinted;
  }

  #rerank(
    ids: readonly number[],
    question: string,
    asked: readonly Term[],
    form: readonly string[],
  ): number[] {
    return ids
      .map((i, rank) => {
        const t = this.#tokens[i];
        const p = this.passages[i];
        if (t === undefined || p === undefined) return { i, s: 0 };
        // A long passage contains more words by chance.
        const length = 1 + 0.12 * Math.log2(Math.max(1, t.list.length / 60));
        const match = (this.relevance(i, asked, form) * kindWeight(p.path, question)) / length;
        const named = p.label !== "" ? 1.1 : preamble(p) ? 0.7 : 1;
        return { i, s: match * named + 0.5 / (rank + 2) };
      })
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .map((x) => x.i);
  }

  search(question: string, variant: Variant, limit = 10): Ranked[] {
    const { terms, form } = readTerms(question);
    if (terms.length === 0) return [];
    const asked = terms.map((t) => t.word);
    const related = [...new Set([...terms.flatMap((t) => t.also), ...form])];
    const lexical = this.#lexical(asked, related);
    const order = ((): number[] => {
      switch (variant) {
        case "lexical":
          return lexical;
        case "vector":
          return this.#similar(question, [...asked, ...related]);
        case "graph":
          return fuse([
            [lexical, 1],
            [this.#expand(lexical), 0.5],
          ]);
        case "rerank":
          return this.#rerank(lexical, question, terms, form);
        case "hybrid": {
          const base = fuse([
            [lexical, 1],
            [this.#similar(question, [...asked, ...related]), 0.5],
          ]);
          const wide = fuse([
            [base, 1],
            [this.#expand(base), 0.4],
          ]);
          return this.#rerank(wide.slice(0, POOL), question, terms, form);
        }
      }
    })();
    return order.slice(0, limit).flatMap((i) => {
      const passage = this.passages[i];
      return passage === undefined ? [] : [{ passage, score: this.relevance(i, terms, form) }];
    });
  }
}

/** Reciprocal rank fusion. Ties go to the earlier passage, so runs repeat exactly. */
function fuse(lists: readonly (readonly [readonly number[], number])[]): number[] {
  const score = new Map<number, number>();
  for (const [ids, weight] of lists) {
    ids.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + weight / (rank + 20)));
  }
  return [...score].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id);
}
