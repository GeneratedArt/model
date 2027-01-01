import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256, structuredDigest } from "@generatedart/contracts";
import {
  CardError,
  compareVersions,
  parseCard,
  parseReview,
  parseSource,
  parseSupport,
  type Browser,
  type Card,
  type Family,
  type Review,
  type Source,
  type Support,
  type Target,
} from "./card.ts";
import { EXPERIMENTS } from "./oracles.ts";

export interface Contents {
  readonly cards: readonly unknown[];
  readonly sources: readonly unknown[];
  readonly reviews: readonly unknown[];
  readonly support: Readonly<Record<string, unknown>>;
  /** Card ID to a digest of the example and oracle behind it. */
  readonly code?: Readonly<Record<string, string>>;
}

export interface Query {
  readonly text?: string;
  readonly family?: Family;
  readonly target?: Target;
  /** `tested` leaves out methods that were only described. */
  readonly evidence?: "tested" | "any";
  /** Leaves out cards without a current, independent approval. */
  readonly approvedOnly?: boolean;
  readonly browser?: { readonly name: Browser; readonly version: string };
  readonly library?: { readonly name: string; readonly version: string };
}

export interface Hit {
  readonly card: Card;
  readonly digest: string;
  readonly review: "unreviewed" | "approved" | "disputed" | "outdated";
  readonly evidence: "tested" | "specified";
  /** Works named for influence only. */
  readonly influences: readonly string[];
  /** Statements for the asked version. Without a version, every one of them. */
  readonly statements: readonly string[];
  readonly warnings: readonly string[];
}

export interface History {
  readonly source: Source;
  readonly cards: readonly string[];
}

/** What a target needs from the browser, whatever the card. */
const TARGET_NEEDS: Partial<Record<Target, string>> = {
  "webgl-glsl": "webgl2",
  "webgpu-wgsl": "webgpu",
};

export class Library {
  readonly #cards = new Map<string, Card>();
  readonly #sources = new Map<string, Source>();
  readonly #reviews: readonly Review[];
  readonly #support = new Map<string, Support>();
  readonly #revoked = new Set<string>();
  readonly #code: Readonly<Record<string, string>>;

  constructor(contents: Contents) {
    this.#code = contents.code ?? {};
    for (const s of contents.sources.map(parseSource)) {
      if (this.#sources.has(s.id)) throw new CardError("sources", "two sources share an ID");
      this.#sources.set(s.id, s);
    }
    for (const [key, value] of Object.entries(contents.support)) {
      const support = parseSupport(value);
      this.#source(support.source, "support");
      this.#support.set(key, support);
    }
    for (const c of contents.cards.map(parseCard)) {
      if (this.#cards.has(c.id)) throw new CardError("cards", "two cards share an ID");
      for (const s of c.sources) this.#source(s.id, `cards/${c.id}`);
      for (const n of c.needs) {
        if (!this.#support.has(n)) throw new CardError(`cards/${c.id}`, "needs an unknown feature");
      }
      this.#cards.set(c.id, c);
    }
    this.#reviews = contents.reviews.map(parseReview);
    for (const r of this.#reviews) {
      const card = this.#cards.get(r.card);
      if (card === undefined) throw new CardError("reviews", "reviews an unknown card");
      if (card.author === r.reviewer) throw new CardError("reviews", "an author reviewed a card");
    }
  }

  #source(id: string, path: string): Source {
    const s = this.#sources.get(id);
    if (s === undefined) throw new CardError(path, "names an unknown source");
    return s;
  }

  get cards(): readonly Card[] {
    return [...this.#cards.values()];
  }
  get sources(): readonly Source[] {
    return [...this.#sources.values()];
  }

  /** Covers the card, its exact sources and its code, so a change to any needs a new review. */
  digest(id: string): string {
    const card = this.#cards.get(id);
    if (card === undefined) throw new CardError("cards", "unknown card");
    const sources = card.sources.map((s) => this.#source(s.id, id));
    const keys = this.#capabilities(card);
    const capabilities = [...keys].sort().map((key) => {
      const support = this.#support.get(key);
      return support === undefined
        ? { key, support: null }
        : {
            key,
            support,
            source: this.#source(support.source, id),
          };
    });
    return structuredDigest("method-card/3", {
      card,
      sources,
      capabilities,
      code: this.#code[id] ?? null,
    });
  }

  #review(id: string): Hit["review"] {
    const digest = this.digest(id);
    const all = this.#reviews.filter((r) => r.card === id);
    const current = all.filter((r) => r.digest === digest);
    // One open dispute outweighs any number of approvals.
    if (current.some((r) => r.verdict === "disputed")) return "disputed";
    if (current.length > 0) return "approved";
    return all.length > 0 ? "outdated" : "unreviewed";
  }

  #capabilities(card: Card): Set<string> {
    return new Set([
      ...card.needs,
      ...card.implementation.targets.flatMap((target) => TARGET_NEEDS[target] ?? []),
    ]);
  }

  #usesSource(card: Card, source: string): boolean {
    return (
      card.sources.some(({ id }) => id === source) ||
      [...this.#capabilities(card)].some((key) => this.#support.get(key)?.source === source)
    );
  }

  /** Withdraws a source and returns every dependent card that can no longer be served. */
  revoke(sourceId: string): string[] {
    this.#source(sourceId, "revoke");
    this.#revoked.add(sourceId);
    return this.cards.filter((card) => this.#usesSource(card, sourceId)).map(({ id }) => id);
  }

  #served(): Card[] {
    return this.cards.filter((card) =>
      [...this.#revoked].every((source) => !this.#usesSource(card, source)),
    );
  }

  query(q: Query): Hit[] {
    const wanted = (q.text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return this.#served()
      .filter(
        (c) =>
          (q.family === undefined || c.family === q.family) &&
          (q.target === undefined ||
            c.implementation.targets.includes(q.target) ||
            c.implementation.targets.includes("any")) &&
          (q.evidence !== "tested" || c.implementation.status === "tested"),
      )
      .map((c) => {
        const has = [c.id, c.title, c.family, ...Object.values(c.topics).flat()].join(" ");
        const body = `${c.specification} ${c.history}`.toLowerCase();
        const score = wanted.reduce(
          (n, w) => n + (has.toLowerCase().includes(w) ? 3 : body.includes(w) ? 1 : 0),
          0,
        );
        return { c, score };
      })
      .filter(({ score }) => wanted.length === 0 || score > 0)
      .sort((a, b) => b.score - a.score || (a.c.id < b.c.id ? -1 : 1))
      .map(({ c }) => this.#hit(c, q))
      .filter((h) => q.approvedOnly !== true || h.review === "approved");
  }

  #hit(card: Card, q: Query): Hit {
    const review = this.#review(card.id);
    const { statements, warnings } = this.#versions(card, q);
    if (card.implementation.status !== "tested") warnings.push("Described only. Never run here.");
    if (review !== "approved") warnings.push(`Independent review: ${review}.`);
    return {
      card,
      digest: this.digest(card.id),
      review,
      evidence: card.implementation.status,
      influences: card.sources
        .filter((s) => s.role === "history")
        .map((s) => this.#source(s.id, card.id).title),
      statements,
      warnings: [...this.#browser(card, q), ...warnings],
    };
  }

  #browser(card: Card, q: Query): string[] {
    const { browser } = q;
    if (browser === undefined) return [];
    const who = `${browser.name} ${browser.version}`;
    const targets = q.target === undefined ? card.implementation.targets : [q.target];
    const needs = new Set([...card.needs, ...targets.flatMap((t) => TARGET_NEEDS[t] ?? [])]);
    return [...needs].flatMap((need) => {
      const support = this.#support.get(need);
      if (support === undefined || this.#revoked.has(support.source))
        return [`Support for ${need} is unknown.`];
      const full = support.full[browser.name];
      const partial = support.partial[browser.name];
      if (full !== null && compareVersions(browser.version, full) >= 0) return [];
      if (partial !== null && compareVersions(browser.version, partial) >= 0) {
        return [`${need} is only partly supported in ${who}.`];
      }
      return [`${need} is not supported in ${who}.`];
    });
  }

  #versions(card: Card, q: Query): { statements: string[]; warnings: string[] } {
    const { library } = q;
    if (card.versions.length === 0) return { statements: [], warnings: [] };
    if (library === undefined) {
      return {
        statements: card.versions.map((v) => `${range(v)}: ${v.statement}`),
        warnings: ["The documentation differs between library versions. Name one."],
      };
    }
    const name = library.name.toLowerCase().replace(/\.?js$/, "");
    const about = card.versions.filter((v) => v.library === name);
    const apply = about.filter(
      (v) =>
        compareVersions(library.version, v.from) >= 0 &&
        (v.before === null || compareVersions(library.version, v.before) < 0),
    );
    return {
      statements: apply.map((v) => v.statement),
      warnings:
        apply.length === 0
          ? [`Nothing is recorded for ${library.name} ${library.version}.`]
          : new Set(apply.map((v) => v.statement)).size > 1
            ? [`Conflicting documentation for ${library.name} ${library.version}.`]
            : [],
    };
  }

  /** Works cited for influence, kept apart from anything that was implemented. */
  history(text = ""): History[] {
    const wanted = text.toLowerCase();
    return this.sources
      .filter((s) => !this.#revoked.has(s.id))
      .map((source) => ({
        source,
        cards: this.#served()
          .filter((c) => c.sources.some((s) => s.id === source.id && s.role === "history"))
          .map((c) => c.id),
      }))
      .filter(
        (h) =>
          h.cards.length > 0 &&
          `${h.source.title} ${h.source.authors}`.toLowerCase().includes(wanted),
      );
  }
}

const range = (v: Card["versions"][number]): string =>
  `${v.library} ${v.from}${v.before === null ? " and later" : ` up to ${v.before}`}`;

/**
 * Whole files, because examples and oracles share helpers. That errs towards a new review: any
 * change to the oracles makes every approval outdated.
 */
function codeDigests(): Record<string, string> {
  const digest = (path: string): string => sha256(readFileSync(join(import.meta.dirname, path)));
  const shared = [
    digest("oracles.ts"),
    ...readdirSync(join(import.meta.dirname, "examples"))
      .sort()
      .map((n) => digest(join("examples", n))),
  ];
  const all = structuredDigest("method-card-code/1", shared);
  return Object.fromEntries(Object.keys(EXPERIMENTS).map((id) => [id, all]));
}

/** Reads the library in this folder. */
export function loadLibrary(root = join(import.meta.dirname, "..")): Library {
  const read = (path: string): unknown => JSON.parse(readFileSync(join(root, path), "utf8"));
  const names = readdirSync(join(root, "cards")).sort();
  return new Library({
    cards: names.map((n) => read(join("cards", n))),
    sources: read("sources.json") as unknown[],
    reviews: read("reviews.json") as unknown[],
    support: read("support.json") as Record<string, unknown>,
    code: codeDigests(),
  });
}
