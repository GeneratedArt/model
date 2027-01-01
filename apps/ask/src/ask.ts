import {
  CLASSIFICATIONS,
  structuredDigest,
  validateRecord,
  verifyContent,
  type Claim,
  type SourceRef,
} from "@generatedart/contracts";
import type { Memory } from "@generatedart/memory";
import {
  analyse,
  extract,
  link,
  passages,
  type Finding,
  type Graph,
  type GraphStore,
  type Passage,
  type Project,
} from "@generatedart/repo-graph";
import { outside } from "./live.ts";
import { engineeringFactQuery, extractFact, factRows, parseFactQuery } from "./fact-service.ts";
import {
  historySearch,
  timeline,
  type Observation,
  type TimelineChange,
} from "../../../packages/change-history/src/history.ts";
import { rankNative, type NativeMode } from "./native-retrieval.ts";
import { localRetrieval } from "./local-retrieval.ts";
import { DEFAULT_VARIANT, Retriever, type Embed, type Ranked, type Variant } from "./retrieve.ts";
import { PROBLEM, terms, words, type Term } from "./words.ts";

export interface ProjectGrants {
  permits(request: {
    readonly namespace: string;
    readonly repositoryId: number;
    readonly revision: string;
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
  readonly issuedFor: { readonly purpose: string; readonly at: string };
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

export interface SourcePolicy {
  view(request: {
    readonly repositoryId: number;
    readonly namespace: string;
    readonly revision: string;
    readonly purpose: string;
    readonly at: string;
  }): {
    readonly epoch: string;
    permits(source: { readonly path: string; readonly blob: string }): boolean;
  } | null;
}

interface Scope {
  readonly key: string;
  readonly paths: ReadonlySet<string> | undefined;
}

export interface AskOptions {
  readonly store: GraphStore;
  readonly project: Project;
  readonly grants: ProjectGrants;
  readonly evidenceClass: "synthetic" | "observed";
  readonly sources?: SourcePolicy;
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

  #request(q: Pick<Question, "revision" | "purpose" | "at">) {
    const { project } = this.#options;
    return {
      namespace: project.namespace,
      repositoryId: project.repositoryId,
      revision: q.revision,
      purpose: q.purpose,
      at: q.at,
    };
  }

  #scope(q: Pick<Question, "revision" | "purpose" | "at">): Scope {
    const { grants, project, store, sources } = this.#options;
    const request = this.#request(q);
    let ok = false;
    try {
      ok = (grants.permits(request) as unknown) === true;
    } catch {
      // An unavailable policy is a refusal.
    }
    if (!ok) {
      this.#cache.clear();
      this.#clearLoaded();
      throw new NotPermitted("no active grant for this project and purpose");
    }
    store.assertProject(project);
    const report = store.report(project.namespace, q.revision);
    if (report === null) {
      this.#clearLoaded();
      this.#cache.clear();
      throw new Error("revision is not indexed");
    }
    const indexedRevision = [q.revision, report.graphDigest, report.selectionDigest];
    if (sources === undefined)
      return { key: structuredDigest("ask-index-scope/1", indexedRevision), paths: undefined };
    try {
      const current = sources.view(request);
      if (current === null || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(current.epoch)) throw new Error();
      const allowed = store
        .identities(project.namespace, q.revision)
        .filter((file) => (current.permits(file) as unknown) === true);
      return {
        key: structuredDigest("ask-source-scope/1", [indexedRevision, current.epoch, allowed]),
        paths: new Set(allowed.map(({ path }) => path)),
      };
    } catch {
      this.#cache.clear();
      this.#clearLoaded();
      throw new NotPermitted("source permission unavailable");
    }
  }

  #clearLoaded(): void {
    for (const loaded of this.#loaded.values()) loaded.retriever.close();
    this.#loaded.clear();
  }

  #load(revision: string, scope: Scope): Loaded {
    const { store, project } = this.#options;
    const known = scope.paths === undefined ? this.#loaded.get(scope.key) : undefined;
    if (known !== undefined) return known;
    const files = store.files(project.namespace, revision, scope.paths);
    const graph =
      scope.paths === undefined
        ? store.graph(project.namespace, revision)
        : link(project.namespace, files);
    const loaded = {
      graph,
      findings:
        scope.paths === undefined
          ? analyse(graph, files, store.exclusions(project.namespace, revision))
          : [],
      retriever: new Retriever(
        files.flatMap((f) => passages(f.path, f.source, f.facts)),
        graph,
        this.#options.embed ?? null,
      ),
    };
    if (scope.paths === undefined) {
      if (this.#loaded.size >= 8) this.#clearLoaded();
      this.#loaded.set(scope.key, loaded);
    }
    return loaded;
  }

  #recheck(q: Question, scope: Scope): void {
    if (this.#scope(q).key !== scope.key)
      throw new NotPermitted("source permissions changed during retrieval");
  }

  /** Permission is checked before anything is searched and again before returning. */
  search(q: Question, limit = 10): Ranked[] {
    const scope = this.#scope(q);
    const { retriever } = this.#load(q.revision, scope);
    try {
      const result = retriever.search(q.text, q.variant ?? DEFAULT_VARIANT, limit);
      this.#recheck(q, scope);
      return result;
    } finally {
      if (scope.paths !== undefined) retriever.close();
    }
  }

  ask(q: Question): Answer {
    const scope = this.#scope(q);
    const structured = outside(q.text) === null ? engineeringFactQuery(q.text) : null;
    if (structured !== null) {
      const result = this.fact(q, structured);
      const measured = result.citations.reduce(
        (sum, item) => sum + item.source.content.byteLength,
        0,
      );
      const budget = q.budget ?? 12_000;
      const answered = result.status === "answered" && measured <= budget;
      const body: Omit<Answer, "digest"> = {
        schema: "answer/1",
        question: q.text,
        project: this.#options.project.namespace,
        revision: q.revision,
        variant: q.variant ?? DEFAULT_VARIANT,
        issuedFor: { purpose: q.purpose, at: q.at },
        status: answered ? "answered" : "abstained",
        reason: answered
          ? null
          : measured > budget
            ? "The exact citations exceed the requested budget."
            : result.reason === "conflict"
              ? "Multiple permitted declarations match this question."
              : "No unique supported declaration answers this question.",
        statements: answered
          ? [
              {
                text: `${structured.name}: ${JSON.stringify(result.value)}`,
                kind: "fact",
                basis: "analysis",
                confidence: "high",
                citations: result.citations,
                lesson: null,
              },
            ]
          : [],
        uncertainty: ["Source was read, not run."],
        unresolved: [],
        retrieved: answered
          ? result.citations.map(({ path, start, end }) => ({ path, start, end }))
          : [],
        context: {
          budget,
          used: answered ? measured : 0,
          dropped: answered ? 0 : result.citations.length,
        },
      };
      this.#recheck(q, scope);
      return freeze({ ...body, digest: structuredDigest("answer/1", body) });
    }
    const lessons = scope.paths === undefined ? this.#lessons(q) : [];
    const key = structuredDigest("answer-key/2", [
      q.text,
      q.revision,
      q.purpose,
      q.at,
      q.variant ?? DEFAULT_VARIANT,
      q.budget ?? null,
      scope.key,
      lessons.map((l) => l.digest),
    ]);
    const cached = scope.paths === undefined ? this.#cache.get(key) : undefined;
    if (cached !== undefined) {
      this.#recheck(q, scope);
      return cached;
    }
    const loaded = this.#load(q.revision, scope);
    let answer: Answer;
    try {
      answer = freeze(this.#answer(q, lessons, loaded));
    } finally {
      if (scope.paths !== undefined) loaded.retriever.close();
    }
    this.#recheck(q, scope);
    if (scope.paths === undefined) {
      const live = new Set(lessons.map((l) => l.digest));
      for (const [k, a] of this.#cache) {
        const used = a.statements.flatMap((s) => (s.lesson === null ? [] : [s.lesson.digest]));
        if (a.question === q.text && used.some((d) => !live.has(d))) this.#cache.delete(k);
      }
      if (this.#cache.size >= 128) this.#cache.clear();
      this.#cache.set(key, answer);
    }
    return answer;
  }

  nativeSearch(
    q: Question,
    mode: NativeMode = "lexical",
    options: { approval?: string; paths?: readonly string[]; completeCorpus?: boolean } = {},
  ) {
    const scope = this.#scope(q);
    const { store, project } = this.#options;
    const learned =
      mode === "dense" || mode === "learned-fusion" || mode === "rerank-10" || mode === "rerank-25";
    if (learned && options.approval === undefined)
      throw new Error("local_retrieval_approval_required");
    const local =
      learned && options.approval !== undefined
        ? localRetrieval(options.approval, project, q, mode === "learned-fusion" ? "fusion" : mode)
        : undefined;
    const selected = options.paths ?? (local === undefined ? undefined : [...local.paths]);
    const paths =
      selected === undefined
        ? scope.paths
        : new Set(
            selected.filter(
              (path) => (scope.paths?.has(path) ?? true) && (local?.paths.has(path) ?? true),
            ),
          );
    if (selected !== undefined && selected.length !== paths?.size)
      throw new NotPermitted("source permission unavailable");
    const files = store.files(project.namespace, q.revision, paths);
    if (selected !== undefined && files.length !== selected.length)
      throw new Error("retrieval_source_unavailable");
    this.#recheck(q, scope);
    const rows = rankNative(project, q, files, scope.key, mode, local, options.completeCorpus);
    this.#recheck(q, scope);
    const citations = rows.hits.map((row) =>
      this.#cite(q, { ...row, shows: row.symbol || "matching source" }),
    );
    this.#recheck(q, scope);
    return {
      version: 1,
      revision: q.revision,
      mode,
      citations,
      considered: rows.considered,
      retained: rows.retained,
      execution: rows.execution,
    };
  }

  /** Learned similarity can suggest citations. A factual conclusion still needs a verified declaration. */
  grounded(q: Question, mode: NativeMode, options: Parameters<Ask["nativeSearch"]>[2] = {}) {
    const scope = this.#scope(q);
    if (outside(q.text) !== null)
      return {
        status: "abstained" as const,
        reason: "external_evidence_required",
        evidence: null,
        fact: null,
      };
    const input = engineeringFactQuery(q.text);
    if (input !== null) {
      const fact = this.fact(q, input, options.paths);
      this.#recheck(q, scope);
      return { status: fact.status, reason: fact.reason, evidence: null, fact };
    }
    const evidence = this.nativeSearch(q, mode, options);
    this.#recheck(q, scope);
    return {
      status: evidence.citations.length > 0 ? ("partial" as const) : ("abstained" as const),
      reason: "no_supported_fact",
      evidence,
      fact: null,
    };
  }

  fact(q: Question, input: unknown, selected?: readonly string[]) {
    const scope = this.#scope(q);
    const query = parseFactQuery(input);
    const { store, project } = this.#options;
    if (selected?.some((path) => scope.paths?.has(path) === false))
      throw new NotPermitted("source permission unavailable");
    const paths = selected === undefined ? scope.paths : new Set(selected);
    if (
      selected !== undefined &&
      selected.some((path) => store.pathStatus(project.namespace, q.revision, path) !== "indexed")
    )
      throw new Error("retrieval_source_unavailable");
    const named = query.path;
    const source =
      named !== undefined && paths?.has(named) !== false
        ? store.file(project.namespace, q.revision, named)
        : null;
    // Reparse named source from pinned bytes before using its fact cache.
    const sources =
      named === undefined
        ? store.files(project.namespace, q.revision, paths)
        : source === null
          ? []
          : [
              {
                ...source,
                path: named,
                facts: extract(named, source.source.replaceAll("\r\n", "\n")),
              },
            ];
    const result = extractFact(query, factRows(query, sources));
    const citations = result.evidence.map((row) => this.#cite(q, { ...row, shows: row.name }));
    this.#recheck(q, scope);
    const body = {
      version: 1,
      query,
      repositoryId: project.repositoryId,
      repository: project.repository,
      revision: q.revision,
      status: result.status,
      reason: result.reason,
      value: result.value,
      citations,
    };
    return { ...body, digest: structuredDigest("grounded-fact/1", body) };
  }

  factDifference(q: Question, before: string, input: unknown) {
    const earlier = { ...q, revision: before };
    const priorScope = this.#scope(earlier);
    const nextScope = this.#scope(q);
    const old = this.fact(earlier, input);
    const next = this.fact(q, input);
    this.#recheck(earlier, priorScope);
    this.#recheck(q, nextScope);
    const status =
      old.status !== "answered" || next.status !== "answered"
        ? "unresolved"
        : structuredDigest("fact-value/1", old.value) ===
            structuredDigest("fact-value/1", next.value)
          ? "unchanged"
          : "changed";
    const body = { version: 1, status, before: old, after: next };
    return { ...body, digest: structuredDigest("grounded-difference/1", body) };
  }

  verifyFact(q: Question, input: unknown, answer: unknown, paths?: readonly string[]): boolean {
    try {
      return (
        structuredDigest("verified-grounded-fact/1", answer) ===
        structuredDigest("verified-grounded-fact/1", this.fact(q, input, paths))
      );
    } catch {
      return false;
    }
  }

  #historyScope(q: Question, change: TimelineChange): boolean {
    const { project, store } = this.#options;
    const checks = [
      { revision: change.beforeRevision, path: change.path, blob: change.before },
      {
        revision: change.revision,
        path: change.rename ?? change.path,
        blob: change.rename === null ? change.after : change.before,
      },
    ];
    try {
      return checks.every((check) => {
        const scope = this.#scope({ ...q, revision: check.revision });
        if (check.blob === null)
          return (
            scope.paths === undefined &&
            store.report(project.namespace, check.revision)?.coverage === "complete" &&
            !store
              .identities(project.namespace, check.revision)
              .some(({ path }) => path === check.path) &&
            !store
              .exclusions(project.namespace, check.revision)
              .some(({ path }) => path === check.path)
          );
        return (
          (scope.paths === undefined || scope.paths.has(check.path)) &&
          store.file(project.namespace, check.revision, check.path)?.blob === check.blob
        );
      });
    } catch {
      return false;
    }
  }

  changes(q: Question, path: string, observations: readonly Observation[]) {
    const active = this.#scope(q);
    const changes = timeline(observations, this.#options.project.repositoryId, path, q.at).filter(
      (change) => this.#historyScope(q, change),
    );
    this.#recheck(q, active);
    return changes.filter((change) => this.#historyScope(q, change));
  }

  /** Only approved local history observations are accepted by this surface. */
  searchHistory(q: Question, observations: readonly Observation[]) {
    const active = this.#scope(q);
    const { project } = this.#options;
    const hits = historySearch(
      observations,
      project.repositoryId,
      q.text,
      (change) => this.#historyScope(q, change),
      q.at,
    );
    this.#recheck(q, active);
    return hits
      .filter(({ change }) => this.#historyScope(q, change))
      .map((hit) => ({
        ...hit,
        pullRequest: `https://github.com/${project.repository}/pull/${hit.change.number}`,
        issueReferences: hit.issues.map(
          (number) => `https://github.com/${project.repository}/issues/${number}`,
        ),
      }));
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

  verifyCitation(q: Question, citation: Citation): boolean {
    try {
      const current = this.#scope(q);
      if (current.paths !== undefined && !current.paths.has(citation.path)) return false;
      if (citation.source.createdAt > q.at) return false;
      const rebuilt = this.#cite({ ...q, at: citation.source.createdAt }, citation);
      this.#recheck(q, current);
      return (
        rebuilt.source.digest === citation.source.digest &&
        structuredDigest("citation-readback/1", rebuilt.source) ===
          structuredDigest("citation-readback/1", citation.source)
      );
    } catch {
      return false;
    }
  }

  #answer(q: Question, lessons: readonly Claim[], loaded: Loaded): Answer {
    const { graph, findings, retriever } = loaded;
    const variant = q.variant ?? DEFAULT_VARIANT;
    const budget = q.budget ?? 12_000;
    const { terms: asked, form } = terms(q.text);
    const ranked = retriever.search(q.text, variant, 12);
    const beyond = outside(q.text);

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
    if (beyond?.certain !== true && !foreign && support >= 0.22) {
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
    const open =
      lead === "gap" || lead === "conflict" || statements.every((item) => item.kind === "quote");
    const status =
      statements.length === 0
        ? "abstained"
        : beyond === null && !weak && !open
          ? "answered"
          : "partial";
    const reason =
      beyond?.reason ??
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
      issuedFor: { purpose: q.purpose, at: q.at },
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
   * Replays the answer against the pinned source, then checks current authorization and bytes.
   * Permission-scoped answers and lessons require an explicit current use.
   */
  verify(answer: Answer, use?: { readonly purpose: string; readonly at: string }): boolean {
    const { store, project, memory } = this.#options;
    const { digest, ...body } = answer;
    if (
      answer.project !== project.namespace ||
      store.report(project.namespace, answer.revision) === null
    )
      return false;
    let paths: ReadonlySet<string> | undefined;
    if (
      this.#options.sources !== undefined ||
      project.classification !== "public" ||
      use !== undefined
    ) {
      if (use === undefined) return false;
      try {
        paths = this.#scope({ ...use, revision: answer.revision }).paths;
      } catch {
        return false;
      }
    }
    if (structuredDigest("answer/1", JSON.parse(JSON.stringify(body))) !== digest) return false;
    try {
      if (
        use !== undefined &&
        (use.purpose !== answer.issuedFor.purpose ||
          Date.parse(use.at) < Date.parse(answer.issuedFor.at))
      )
        return false;
      const fresh = this.ask({
        ...answer.issuedFor,
        ...(use ?? {}),
        revision: answer.revision,
        text: answer.question,
        variant: answer.variant,
        budget: answer.context.budget,
      });
      if (answerContentDigest(fresh) !== answerContentDigest(answer)) return false;
    } catch {
      return false;
    }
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
      if (paths !== undefined && (c === undefined || !paths.has(c.path))) return false;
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
        if (paths !== undefined && !paths.has(c.path)) return false;
        const file = store.file(project.namespace, answer.revision, c.path);
        const origin = c.source.origin;
        if (
          file === null ||
          c.source.project !== project.namespace ||
          origin.kind !== "git" ||
          origin.subject.repositoryId !== project.repositoryId ||
          origin.subject.repository !== project.repository ||
          origin.subject.revision !== answer.revision ||
          origin.locator.path !== c.path ||
          origin.locator.blobSha !== file.blob ||
          origin.locator.startLine !== c.start ||
          origin.locator.endLine !== c.end
        )
          return false;
        const lines = file.source.split(/(?<=\n)/).slice(c.start - 1, c.end);
        try {
          validateRecord(c.source);
          verifyContent(c.source, Buffer.from(lines.join("")));
          return true;
        } catch {
          return false;
        }
      });
  }
}

function answerContentDigest(answer: Answer): string {
  const { digest: _digest, issuedFor: _issuedFor, statements, ...body } = answer;
  return structuredDigest("answer-grounding/1", {
    ...body,
    statements: statements.map(({ citations, ...statement }) => ({
      ...statement,
      citations: citations.map(({ source, ...location }) => {
        const { digest: _digest, createdAt: _createdAt, ...proof } = source;
        return { ...location, source: proof };
      }),
    })),
  });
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
