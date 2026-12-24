import {
  CLASSIFICATIONS,
  structuredDigest,
  verifyContent,
  type Claim,
  type SourceRef,
} from "@generatedart/contracts";
import type { Memory } from "@generatedart/memory";
import {
  analyse,
  passages,
  type Finding,
  type Graph,
  type GraphStore,
  type Passage,
  type Project,
} from "@generatedart/repo-graph";
import { DEFAULT_VARIANT, Retriever, type Embed, type Ranked, type Variant } from "./retrieve.ts";
import { PROBLEM, terms, words, type Term } from "./words.ts";

export interface ProjectGrants {
  permits(request: {
    readonly namespace: string;
    readonly purpose: string;
    readonly at: string;
  }): boolean;
}

export interface Citation {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly shows: string;
  readonly source: SourceRef;
}

export interface Statement {
  readonly text: string;
  /** `quote` repeats source text. `lesson` comes from approved memory. */
  readonly kind: "fact" | "inference" | "conflict" | "gap" | "quote" | "lesson";
  readonly basis: "implemented" | "configured" | "documented" | "analysis" | "reviewed";
  readonly confidence: "low" | "medium" | "high";
  readonly citations: readonly Citation[];
  readonly lesson: {
    readonly id: string;
    readonly digest: string;
    /** What the reviewed claim itself is. A lesson can record that something is unknown. */
    readonly kind: Claim["kind"];
  } | null;
}

export interface Answer {
  readonly schema: "answer/1";
  readonly question: string;
  readonly project: string;
  readonly revision: string;
  readonly variant: Variant;
  /** `partial` gives related evidence for a question the repository cannot settle. */
  readonly status: "answered" | "partial" | "abstained";
  readonly reason: string | null;
  readonly statements: readonly Statement[];
  readonly uncertainty: readonly string[];
  readonly unresolved: readonly string[];
  readonly retrieved: readonly {
    readonly path: string;
    readonly start: number;
    readonly end: number;
  }[];
  readonly context: { readonly budget: number; readonly used: number; readonly dropped: number };
  readonly digest: string;
}

export interface Question {
  readonly text: string;
  readonly revision: string;
  readonly purpose: string;
  readonly at: string;
  readonly variant?: Variant;
  /** Most characters of source an answer may rest on. */
  readonly budget?: number;
}

export interface AskOptions {
  readonly store: GraphStore;
  readonly project: Project;
  readonly grants: ProjectGrants;
  readonly evidenceClass: "synthetic" | "observed";
  readonly memory?: Memory;
  /** A local embedding for the `vector` and `hybrid` variants. Without it they use n-grams. */
  readonly embed?: Embed;
}

/** Lines quoted from a short and from a long passage. */
const WHOLE = 32;
const EXCERPT = 20;

export class NotPermitted extends Error {}

interface Loaded {
  readonly graph: Graph;
  readonly findings: readonly Finding[];
  readonly retriever: Retriever;
}

/** Things a checkout can never show. Related evidence may still be worth giving. */
const OUTSIDE: readonly (readonly [string, RegExp])[] = [
  [
    "It asks about live state, which a repository does not record.",
    /\b(?:right now|current (?:depth|signers?|balance|price|status|load)|currently (?:running|live|serving|deployed|in)|at the moment|live (?:in|on|site|version|traffic)|in production (?:today|now)|(?<!\b(?:how|where|why|when) )is (?:it|the (?:[\w-]+ ){0,2}[\w-]+) (?:up|down|deployed|live|running)|(?<!\b(?:how|where|why|when) )are (?:the )?[\w -]+? deployed|has (?:it|the [\w -]+?) been deployed|deployed version|actually (?:deployed|live)|today|yesterday|last (?:night|week|month|year)|this (?:week|month|year)|so far|to date)\b/i,
  ],
  [
    "It asks for usage or operating figures, which a repository does not record.",
    /\b(?:how many (?:\w+ ){0,3}(?:users?|visitors?|collectors?|customers?|sales|sold|minted so|requests? (?:per|do|did|are)|signed up|registered)|(?:average|median|p9\d|peak|actual|monthly|daily) (?:\w+ ){0,3}(?:latency|traffic|cost|bill|spend|revenue|requests?|users?|time|usage)|error rate|uptime|conversion rate|how much (?:\w+ ){0,3}(?:cost|earn|revenue|spend|paid))\b/i,
  ],
];

/** The same question put as "has it been released?" or "what serves traffic?". */
const LIVE: readonly RegExp[] = [
  /^(?:what|who|is|are|was|were)\b.*\bdeployed to production\b/i,
  /^(?:has|have|did|was|were|is|are)\b.*\b(?:rolled out|shipped|launched|released|gone live|went live|go live|in use by)\b/i,
  /\b(?:is|are) (?:\w+ ){0,2}(?:serving|handling|receiving|processing) (?:\w+ ){0,2}(?:traffic|customers?|users?|visitors?)\b/i,
  /\b(?:mainnet|testnet|sepolia|live|production|on-?chain) (?:[\w-]+ ){0,3}address(?:es)?\b/i,
  /\baddress(?:es)?\b.*\b(?:on|to) (?:the )?(?:base|ethereum|mainnet|testnet|sepolia)\b/i,
  /^(?:what|which) (?:is|are|was) (?:the |our )?deployed (?:[\w-]+ ){0,4}address(?:es)?\b/i,
  /^(?:what|which) (?:commit|version|build|release|revision|sha|tag)\b.*\b(?:is|are|was) (?:\w+ )?(?:running|live|deployed|active|serving|released)\b/i,
  /^(?:did|has|have|is|was|when)\b.*\b(?:last|latest|most recent|previous|newest) (?:[\w-]+ )?(?:deploy(?:ment)?|release|build|run|rollout|migration|backup)\b/i,
  /^(?:is|are|was|were) .*\b(?:healthy|unhealthy|online|offline|reachable|responding|degraded|operational|down)\s*(?:\?|$)/i,
  /^(?:do|does|have|has|are|is) (?:any |the |our |many |some )?(?:real )?(?:customers?|users?|collectors?|artists?|people|anyone|anybody)\b.*\b(?:already|yet|currently|still|these days)\b/i,
];

/** The question is about something going wrong, so findings are looked for more widely. */
const CONCERN =
  /\b(?:errors?|invalid|valid|correct\w*|never|missing|not|twice|unsafe|wrong|happens?)\b/i;

export class Ask {
  readonly #options: AskOptions;
  readonly #loaded = new Map<string, Loaded>();
  readonly #cache = new Map<string, Answer>();

  constructor(options: AskOptions) {
    this.#options = options;
  }

  #load(revision: string): Loaded {
    const { store, project } = this.#options;
    if (store.report(project.namespace, revision) === null) {
      this.#loaded.delete(revision);
      throw new Error("revision is not indexed");
    }
    const known = this.#loaded.get(revision);
    if (known !== undefined) return known;
    const files = store.files(project.namespace, revision);
    const graph = store.graph(project.namespace, revision);
    const loaded = {
      graph,
      findings: analyse(graph, files, store.exclusions(project.namespace, revision)),
      retriever: new Retriever(
        files.flatMap((f) => passages(f.path, f.source, f.facts)),
        graph,
        this.#options.embed ?? null,
      ),
    };
    this.#loaded.set(revision, loaded);
    return loaded;
  }

  /** Permission is checked before anything is searched, on every call. */
  search(q: Question, limit = 10): Ranked[] {
    this.#permit(q);
    return this.#load(q.revision).retriever.search(q.text, q.variant ?? DEFAULT_VARIANT, limit);
  }

  #permit(q: Question): void {
    const { grants, project } = this.#options;
    const request = { namespace: project.namespace, purpose: q.purpose, at: q.at };
    let ok = false;
    try {
      ok = (grants.permits(request) as unknown) === true;
    } catch {
      // An unavailable policy is a refusal.
    }
    if (!ok) throw new NotPermitted("no active grant for this project and purpose");
  }

  ask(q: Question): Answer {
    this.#permit(q);
    const lessons = this.#lessons(q);
    // Only lessons in force now are part of the key, so a revoked one can never be served again.
    const key = structuredDigest("answer-key/1", [
      q.text,
      q.revision,
      q.variant ?? DEFAULT_VARIANT,
      q.budget ?? null,
      lessons.map((l) => l.digest),
    ]);
    this.#load(q.revision);
    const cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    // The same object is handed out again, so a caller must not be able to change it.
    const answer = freeze(this.#answer(q, lessons));
    const live = new Set(lessons.map((l) => l.digest));
    for (const [k, a] of this.#cache) {
      const used = a.statements.flatMap((s) => (s.lesson === null ? [] : [s.lesson.digest]));
      if (a.question === q.text && used.some((d) => !live.has(d))) this.#cache.delete(k);
    }
    this.#cache.set(key, answer);
    return answer;
  }

  #lessons(q: Question): Claim[] {
    const { memory, project } = this.#options;
    const asked = terms(q.text).terms.map((t) => t.word);
    if (memory === undefined || asked.length === 0) return [];
    return memory
      .search(q.text, { purpose: q.purpose, at: q.at, limit: 3 })
      .map((l) => l.claim)
      .filter((c) => {
        const has = new Set(words(c.statement));
        const applies =
          c.subject === null ||
          (c.subject.revision === q.revision && c.subject.repositoryId === project.repositoryId);
        return (
          c.project === project.namespace &&
          CLASSIFICATIONS.indexOf(c.classification) <=
            CLASSIFICATIONS.indexOf(project.classification) &&
          applies &&
          asked.filter((w) => has.has(w)).length * 2 >= asked.length
        );
      });
  }

  #cite(q: Question, at: { path: string; start: number; end: number; shows: string }): Citation {
    const { store, project, evidenceClass } = this.#options;
    const source = store.cite(project, q.revision, at, {
      policyVersion: "policy-0",
      createdAt: q.at,
      producer: "ask",
      evidenceClass,
    });
    return { ...at, source };
  }

  #answer(q: Question, lessons: readonly Claim[]): Answer {
    const { graph, findings, retriever } = this.#load(q.revision);
    const variant = q.variant ?? DEFAULT_VARIANT;
    const budget = q.budget ?? 12_000;
    const { terms: asked, form } = terms(q.text);
    const ranked = retriever.search(q.text, variant, 12);
    const outside =
      OUTSIDE.find(([, pattern]) => pattern.test(q.text))?.[0] ??
      (LIVE.some((pattern) => pattern.test(q.text)) ? (OUTSIDE[0]?.[0] ?? null) : null);

    // Passages enter in rank order until the budget is spent, so the same question always reads
    // the same source.
    const context: Ranked[] = [];
    let used = 0;
    for (const r of ranked) {
      if (used + r.passage.text.length > budget) continue;
      context.push(r);
      used += r.passage.text.length;
    }
    const best = Math.max(0, ...context.map((r) => r.score));
    const unknown = asked.filter((t) => !retriever.understands(t));
    const weigh = (ts: readonly Term[]): number =>
      ts.reduce((n, t) => n + retriever.termWeight(t), 0);
    // Words this project never uses count against the match, but only by half: people do not
    // speak in identifiers.
    const support = best * (1 - (0.5 * weigh(unknown)) / (weigh(asked) || 1));
    // A name that never occurs, such as a product, means the question is about something else.
    const names = q.text
      .split(/\s+/)
      .slice(1)
      .filter((t) => /^\p{Lu}/u.test(t));
    const foreign = unknown.some((t) => names.some((n) => words(n).includes(t.word)));
    const chosen = this.#findings(q.text, asked, findings, context, retriever);
    const statements: Statement[] = lessons.map((c) => ({
      text: c.statement,
      kind: "lesson",
      basis: "reviewed",
      confidence: c.confidence,
      citations: [],
      lesson: { id: c.id, digest: c.digest, kind: c.kind },
    }));
    for (const f of chosen) {
      statements.push({
        text: f.statement,
        kind: f.kind,
        basis: "analysis",
        confidence: f.confidence,
        citations: f.evidence.map((e) => this.#cite(q, e)),
        lesson: null,
      });
    }
    const weak = support < 0.42 && statements.length === 0;
    if (outside === null && !foreign && support >= 0.22) {
      statements.push(
        ...this.#relations(
          q,
          graph,
          context,
          asked.map((t) => t.word),
        ),
      );
      const wanted = chosen.length >= 3 ? 1 : 4;
      for (const r of context.slice(0, wanted)) {
        statements.push(this.#quote(q, r.passage, asked, form, retriever));
      }
      statements.push(...this.#constants(q, statements));
    }

    // The first statement leads the answer. If it says that something is unknown, so does the answer.
    const lead = lessons[0]?.kind ?? chosen[0]?.kind;
    const open = lead === "gap" || (lessons.length > 0 && lead === "conflict");
    const status =
      statements.length === 0
        ? "abstained"
        : outside === null && !weak && !open
          ? "answered"
          : "partial";
    const reason =
      outside ??
      (status === "partial" && weak
        ? "The match is weak. These are the closest source lines and may not answer the question."
        : null) ??
      (status === "partial" ? "What is known here says that this is not settled." : null) ??
      (status === "abstained"
        ? unknown.length > 0
          ? "Nothing in this revision matches, and some words in the question never occur in it."
          : "No passage in this revision matches the question well enough."
        : null);
    const body: Omit<Answer, "digest"> = {
      schema: "answer/1",
      question: q.text,
      project: this.#options.project.namespace,
      revision: q.revision,
      variant,
      status,
      reason,
      statements,
      uncertainty: uncertainty(statements, best, unknown.length > 0),
      unresolved: [...new Set(chosen.flatMap((f) => f.unresolved))],
      retrieved: context.map(({ passage: p }) => ({ path: p.path, start: p.start, end: p.end })),
      context: { budget, used, dropped: ranked.length - context.length },
    };
    return { ...body, digest: structuredDigest("answer/1", JSON.parse(JSON.stringify(body))) };
  }

  /** Findings that are about the question, best first. */
  #findings(
    text: string,
    asked: readonly Term[],
    findings: readonly Finding[],
    context: readonly Ranked[],
    retriever: Retriever,
  ): Finding[] {
    const problem = PROBLEM.test(text);
    const concern = problem || CONCERN.test(text);
    const near = context.slice(0, 5).map((r) => r.passage);
    return findings
      .map((f) => {
        const has = new Set(
          words([f.statement, f.topic, ...f.evidence.flatMap((e) => [e.shows, e.path])].join(" ")),
        );
        const share = retriever.coverage((w) => (has.has(w) ? 1 : 0), asked);
        const topical = words(f.topic).some((w) => asked.some((t) => t.word === w));
        const met = f.evidence.some((e) =>
          near.some((p) => p.path === e.path && p.start <= e.end && p.end >= e.start),
        );
        return { f, met, score: share + (met ? 0.1 : 0) + (concern && topical ? 0.15 : 0) };
      })
      .filter((x) => x.score >= (problem ? 0.48 : concern ? 0.55 : x.met ? 0.62 : 0.72))
      .sort((a, b) => b.score - a.score || (a.f.id < b.f.id ? -1 : 1))
      .slice(0, problem ? 8 : 3)
      .map((x) => x.f);
  }

  /** Graph edges between things the question names. */
  #relations(
    q: Question,
    graph: Graph,
    context: readonly Ranked[],
    asked: readonly string[],
  ): Statement[] {
    const phrase: Readonly<Record<string, string>> = {
      produces: "sends to queue",
      consumes: "consumes queue",
      guards: "is guarded by",
      reads: "reads table",
      writes: "writes table",
      indexes: "indexes event",
      tests: "tests",
      triggers: "is triggered by",
    };
    const wanted = new Set(asked);
    const near = context.slice(0, 3).map((r) => r.passage);
    const name = (id: string): string => graph.nodes.get(id)?.name ?? id.split("#").at(-1) ?? id;
    return graph.edges
      .filter((e) => {
        if (phrase[e.kind] === undefined || e.resolution !== "resolved") return false;
        if (!near.some((p) => p.path === e.path && p.start <= e.start && p.end >= e.start)) {
          return false;
        }
        const target = words(name(e.to)).filter((w) => w.length > 2);
        const kind = words(`${e.kind} ${phrase[e.kind] ?? ""}`);
        return target.some((w) => wanted.has(w)) || kind.some((w) => wanted.has(w));
      })
      .slice(0, 4)
      .map((e) => ({
        text: `${name(e.from)} ${phrase[e.kind] ?? e.kind} ${name(e.to)}.`,
        kind: "fact",
        basis: "implemented",
        confidence: "high",
        citations: [
          this.#cite(q, { path: e.path, start: e.start, end: e.end, shows: e.note || e.kind }),
        ],
        lesson: null,
      }));
  }

  /** The part of a passage that matches best, word for word. A short function is kept whole. */
  #quote(
    q: Question,
    p: Passage,
    asked: readonly Term[],
    form: readonly string[],
    retriever: Retriever,
  ): Statement {
    const lines = p.text.split("\n");
    const counting = /\bhow (?:many|much|long|often|big|large)\b/i.test(q.text);
    const score = (from: readonly string[]): number => {
      const has = new Set(from.flatMap(words));
      return retriever.coverage((w) => (has.has(w) ? 1 : 0), asked);
    };
    const value = lines.map((l) => {
      const hinted = form.length > 0 && words(l).some((w) => form.includes(w)) ? 0.15 : 0;
      const base = score([l]) + hinted;
      if (/^\s*(?:import\b|\/\/|\/?\*)/.test(l)) return base * 0.5;
      return counting && /\d/.test(l) ? base * 1.3 : base;
    });
    const span = Math.min(lines.length <= WHOLE ? WHOLE : EXCERPT, lines.length);
    let from = 0;
    let top = -1;
    for (let i = 0; i + span <= lines.length; i += 1) {
      const sum =
        score(lines.slice(i, i + span)) * 2 +
        value.slice(i, i + span).reduce((a, b) => a + b, 0) / 2;
      if (sum > top) [from, top] = [i, sum];
    }
    let to = from + span - 1;
    while (to > from && (lines[to] ?? "").trim() === "") to -= 1;
    while (from < to && (lines[from] ?? "").trim() === "") from += 1;
    const at = { path: p.path, start: p.start + from, end: p.start + to };
    const label = p.label === "" ? "" : ` (${p.label})`;
    return {
      text: `${at.path}:${at.start}-${at.end}${label} reads:\n${lines.slice(from, to + 1).join("\n")}`,
      kind: "quote",
      basis: basis(p.path),
      confidence: "high",
      citations: [this.#cite(q, { ...at, shows: p.label || "matching lines" })],
      lesson: null,
    };
  }

  /** Where the named constants in the quoted lines get their values. */
  #constants(q: Question, statements: readonly Statement[]): Statement[] {
    const { store, project } = this.#options;
    const quotes = statements.filter((s) => s.kind === "quote");
    const out = new Map<string, Statement>();
    for (const s of quotes) {
      const [at] = s.citations;
      if (at === undefined || s.basis !== "implemented") continue;
      const lines = (store.file(project.namespace, q.revision, at.path)?.source ?? "").split("\n");
      for (const [name] of s.text.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) {
        const i = lines.findIndex((l) =>
          new RegExp(`\\bconst(?:ant)? ${name}\\b.*=.*;\\s*$`).test(l),
        );
        const line = i + 1;
        const shown = quotes.some((x) =>
          x.citations.some((c) => c.path === at.path && c.start <= line && c.end >= line),
        );
        if (i < 0 || shown) continue;
        const here = { path: at.path, start: line, end: line, shows: name };
        out.set(`${at.path}:${line}`, {
          text: `${at.path}:${line} defines ${name}: ${(lines[i] ?? "").trim()}`,
          kind: "fact",
          basis: "implemented",
          confidence: "high",
          citations: [this.#cite(q, here)],
          lesson: null,
        });
      }
    }
    return [...out.values()].slice(0, 3);
  }

  /**
   * Recomputes the digest, reads every cited line again and compares quotes with those lines.
   * Lessons are looked up in memory, which needs to know what they are used for.
   */
  verify(answer: Answer, use?: { readonly purpose: string; readonly at: string }): boolean {
    const { store, project, memory } = this.#options;
    const { digest, ...body } = answer;
    if (structuredDigest("answer/1", JSON.parse(JSON.stringify(body))) !== digest) return false;
    const used = answer.statements.filter((s) => s.kind === "lesson" || s.lesson !== null);
    if (used.length > 0) {
      const inForce = new Map(
        use === undefined ? [] : memory?.lessons(use).map((c) => [c.digest, c.statement]),
      );
      if (!used.every((s) => s.lesson !== null && inForce.get(s.lesson.digest) === s.text)) {
        return false;
      }
    }
    const quoted = answer.statements.every((s) => {
      if (s.kind !== "quote") return true;
      const [c] = s.citations;
      const lines = store.file(project.namespace, answer.revision, c?.path ?? "")?.source;
      if (c === undefined || lines === undefined) return false;
      const text = lines
        .split("\n")
        .slice(c.start - 1, c.end)
        .join("\n");
      const shown = s.text.replaceAll("\r", "");
      return (
        shown.startsWith(`${c.path}:${c.start}-${c.end}`) &&
        shown.endsWith(` reads:\n${text.replaceAll("\r", "")}`)
      );
    });
    if (!quoted) return false;
    return answer.statements
      .flatMap((s) => s.citations)
      .every((c) => {
        const file = store.file(project.namespace, answer.revision, c.path);
        if (file === null || c.source.project !== project.namespace) return false;
        const lines = file.source.split(/(?<=\n)/).slice(c.start - 1, c.end);
        try {
          verifyContent(c.source, Buffer.from(lines.join("")));
          return true;
        } catch {
          return false;
        }
      });
  }
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}

function basis(path: string): Statement["basis"] {
  if (/\.(?:md|txt)$/i.test(path)) return "documented";
  return /\.(?:toml|jsonc?|ya?ml)$/i.test(path) ? "configured" : "implemented";
}

function uncertainty(all: readonly Statement[], best: number, unknown: boolean): string[] {
  const out: string[] = [];
  const has = (test: (s: Statement) => boolean): boolean => all.some(test);
  if (all.length === 0) return out;
  if (!has((s) => s.kind !== "quote")) {
    out.push("These are the closest source lines. Nothing was concluded from them.");
  }
  if (has((s) => s.kind === "inference")) {
    out.push("An inference depends on behaviour outside this repository.");
  }
  if (has((s) => s.basis === "documented")) {
    out.push("Documentation states an intention. The code may differ.");
  }
  if (best < 0.7 || unknown) out.push("Part of the question has no match in this revision.");
  out.push("Source was read, not run.");
  return out;
}

/**
 * Source text can hold terminal commands and characters that reorder or hide text. They are shown
 * as codes. The result is also valid inside JSON strings.
 */
export function plain(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(/[^\P{C}\n\t]|[\u2028\u2029]/gu, (c) =>
      Array.from(
        { length: c.length },
        (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`,
      ).join(""),
    );
}

/** Every line after the first is marked, so quoted text cannot pass for part of the answer. */
const marked = (text: string): string => plain(text).replaceAll("\n", "\n   | ");

export function render(a: Answer): string {
  const out = [`${a.project} @ ${a.revision}`, `Status: ${a.status}`];
  if (a.reason !== null) out.push(a.reason);
  a.statements.forEach((s, i) => {
    out.push("", `${i + 1}. [${s.kind}, ${s.basis}, ${s.confidence}] ${marked(s.text)}`);
    if (s.lesson !== null) out.push(`   lesson ${s.lesson.id} ${s.lesson.digest}`);
    if (s.kind !== "quote") {
      for (const c of s.citations) out.push(marked(`   ${c.path}:${c.start}-${c.end}  ${c.shows}`));
    }
  });
  if (a.unresolved.length > 0)
    out.push("", "Unresolved:", ...a.unresolved.map((u) => `- ${marked(u)}`));
  if (a.uncertainty.length > 0) {
    out.push("", "Uncertainty:", ...a.uncertainty.map((u) => `- ${u}`));
  }
  return out.join("\n");
}
