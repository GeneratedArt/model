import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  graphDigest,
  prepareRights,
  type Purpose,
  type RightsGraph,
} from "../../../governance/rights/src/index.ts";
import type { Authority, GrantRef } from "../../../governance/revocation-replay/src/journal.ts";

interface Asset {
  readonly subject: string;
  readonly digest: string;
}

export interface Release {
  readonly artist: string;
  readonly credit: string;
  readonly project: string;
  readonly id: string;
  readonly version: number;
  readonly source: string;
  readonly title: string;
  readonly issuer: string;
  readonly consent: "public" | "artist-only" | "withdrawn";
  readonly techniques: readonly string[];
  readonly media: readonly string[];
  readonly accessFeatures: readonly string[];
  readonly influences: readonly string[];
  readonly artwork: Asset;
  readonly software: Asset;
  readonly model: Asset | null;
  readonly thumbnail: Asset | null;
}

export interface Query {
  readonly actor: string | null;
  readonly text: string;
  readonly at: string;
  readonly purpose: "index" | "evaluate" | "display";
  readonly diversify?: boolean;
}

export interface Ranker {
  /** An independently admitted local evaluator attested the exact runtime and model version. */
  readonly qualification: {
    readonly mode: string;
    readonly receipt: string;
    readonly model: Asset;
  };
  score(query: string, metadata: { title: string; facets: readonly string[] }): number | null;
}

const identifier = (v: string) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(v);
const digest = (v: string) => /^sha256:[0-9a-f]{64}$/u.test(v);
const label = (v: string) =>
  typeof v === "string" && v.length >= 1 && v.length <= 120 && !/\p{Cc}/u.test(v);
const terms = (text: string) =>
  new Set(
    text
      .normalize("NFD")
      .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu),
  );

function validate(releases: readonly Release[]) {
  if (releases.length > 10_000) throw new Error("release_catalogue_limit");
  const latest = new Map<string, Release>();
  const revisions = new Set<string>();
  const ids = new Set<string>();
  for (const release of releases) {
    const { artist, project, id, version, credit, source, title, issuer, consent } = release;
    if (
      ![artist, project, id, source, issuer].every(identifier) ||
      ![credit, title].every(label) ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      !["public", "artist-only", "withdrawn"].includes(consent) ||
      ![release.techniques, release.media, release.accessFeatures, release.influences].every(
        (field) => Array.isArray(field) && field.length <= 24 && field.every(label),
      ) ||
      [release.artwork, release.software, release.model, release.thumbnail].some(
        (asset) => asset !== null && (!identifier(asset.subject) || !digest(asset.digest)),
      )
    )
      throw new Error("invalid_release_metadata");
    const key = JSON.stringify([artist, project]);
    const identity = JSON.stringify([key, version]);
    if (revisions.has(identity) || ids.has(id)) throw new Error("duplicate_release_version");
    revisions.add(identity);
    ids.add(id);
    const previous = latest.get(key);
    if (previous === undefined || version > previous.version) latest.set(key, release);
  }
  return [...latest.values()];
}

export interface DiscoveryAuthority {
  graph(): RightsGraph;
  readonly journal: Authority;
  grant(asset: Asset, purpose: Purpose): GrantRef | null;
  confirmRanker?(receipt: string, model: Asset): boolean;
}

export function discover(
  releases: readonly Release[],
  query: Query,
  authority: DiscoveryAuthority,
  ranker?: Ranker,
) {
  if (
    typeof query.text !== "string" ||
    query.text.length > 800 ||
    !["index", "evaluate", "display"].includes(query.purpose)
  )
    throw new Error("invalid_discovery_query");
  if (
    ranker !== undefined &&
    (ranker.qualification.mode !== "verified-local" ||
      !digest(ranker.qualification.receipt) ||
      authority.confirmRanker?.(ranker.qualification.receipt, ranker.qualification.model) !== true)
  ) {
    throw new Error("unqualified_artist_ranker");
  }

  const candidates = validate(releases);
  const scope = authority.journal(query.at);
  const graph = authority.graph();
  const policy = prepareRights(graph);
  const graphSeal = policy.digest;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const evaluated = new Map<string, boolean>();
  const used: { asset: Asset; purpose: Purpose; grant: GrantRef }[] = [];
  function permits(asset: Asset, purpose: Purpose, kinds: readonly string[]): boolean {
    const key = JSON.stringify([asset.subject, asset.digest, purpose, kinds]);
    const prior = evaluated.get(key);
    if (prior !== undefined) return prior;
    const node = nodes.get(asset.subject);
    const grant = authority.grant(asset, purpose);
    const allowed =
      node !== undefined &&
      node.digest === asset.digest &&
      kinds.includes(node.kind) &&
      grant !== null &&
      grant.subject === asset.subject &&
      grant.revision === asset.digest &&
      grant.purpose === purpose &&
      scope.permission(grant) === "eligible" &&
      policy.decide({ subject: asset.subject, purpose, at: query.at }).outcome === "eligible";
    if (allowed) used.push({ asset: { ...asset }, purpose, grant: { ...grant } });
    evaluated.set(key, allowed);
    return allowed;
  }

  function mayDiscover(asset: Asset, kinds: readonly string[]): boolean {
    return (
      permits(asset, "index", kinds) &&
      (query.purpose === "index" || permits(asset, query.purpose, kinds))
    );
  }

  function requireCurrent() {
    const current = authority.journal(query.at);
    if (
      scope.head.digest !== current.head.digest ||
      graphSeal !== graphDigest(authority.graph()) ||
      (ranker !== undefined &&
        authority.confirmRanker?.(ranker.qualification.receipt, ranker.qualification.model) !==
          true) ||
      used.some(({ asset, purpose, grant }) => {
        const active = authority.grant(asset, purpose);
        return (
          active === null ||
          active.subject !== grant.subject ||
          active.revision !== grant.revision ||
          active.purpose !== grant.purpose ||
          active.scope !== grant.scope ||
          active.decision !== grant.decision ||
          current.permission(grant) !== "eligible"
        );
      }) ||
      scope.head.digest !== authority.journal(query.at).head.digest
    )
      throw new Error("artist_discovery_authority_changed");
  }

  if (ranker !== undefined && !permits(ranker.qualification.model, "evaluate", ["model-weights"])) {
    throw new Error("artist_ranker_rights_unavailable");
  }
  const wanted = terms(query.text);
  const hits = [];
  let eligible = 0;
  for (const release of candidates) {
    if (
      release.consent === "withdrawn" ||
      (release.consent === "artist-only" && release.artist !== query.actor) ||
      !mayDiscover(release.artwork, ["artist-source", "output", "derivative"]) ||
      !mayDiscover(release.software, ["platform-software", "dependency"]) ||
      (release.model !== null && !mayDiscover(release.model, ["model-weights"]))
    )
      continue;
    eligible += 1;
    const facets = [...release.techniques, ...release.media, ...release.accessFeatures];
    const categoryTerms = terms(facets.join(" "));
    const titleTerms = terms(release.title);
    const matched = [...wanted].filter((word) => categoryTerms.has(word) || titleTerms.has(word));
    const lexical = matched.reduce((sum, word) => sum + (categoryTerms.has(word) ? 2 : 1), 0);
    let score = 0;
    if (
      ranker !== undefined &&
      permits(release.artwork, "transform", ["artist-source", "output", "derivative"])
    ) {
      requireCurrent();
      score = ranker.score(query.text, { title: release.title, facets }) ?? 0;
      requireCurrent();
    }
    if (!Number.isFinite(score) || score < -1 || score > 1)
      throw new Error("invalid_artist_ranker_score");
    if (lexical === 0 && score <= 0) continue;
    const preview =
      release.thumbnail !== null && permits(release.thumbnail, "display", ["asset"])
        ? release.thumbnail.subject
        : null;
    hits.push({
      release: release.id,
      version: release.version,
      title: release.title,
      credit: release.credit,
      issuer: release.issuer,
      source: release.source,
      releaseDigest: structuredDigest("artist-discovery-release/1", release),
      preview,
      matched,
      artist: release.artist,
      rank: lexical + score,
    });
  }

  requireCurrent();
  const ordered = hits.sort((a, b) => b.rank - a.rank || (a.release < b.release ? -1 : 1));
  if (query.diversify) {
    const seen = new Set<string>();
    const first = ordered.filter((hit) => {
      if (seen.has(hit.artist)) return false;
      seen.add(hit.artist);
      return true;
    });
    first.push(...ordered.filter((hit) => !first.includes(hit)));
    ordered.splice(0, ordered.length, ...first);
  }
  const results = ordered.slice(0, 5).map(({ artist: _artist, rank: _rank, ...result }) => result);
  return {
    version: 1,
    outcome: eligible === 0 ? "no_eligible_releases" : ordered.length === 0 ? "no_match" : "found",
    results,
    receipt: structuredDigest("artist-discovery-result/1", {
      graphSeal,
      epoch: scope.head.epoch,
      at: query.at,
      purpose: query.purpose,
      results,
    }),
  };
}
