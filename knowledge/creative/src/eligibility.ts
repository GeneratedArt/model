import { type Library, type Query, type Hit } from "./library.ts";

/** Technique selection uses the existing independently reviewed gate and a checked technical source. */
export function eligibleMethods(library: Library, query: Query = {}): readonly Hit[] {
  if (
    query.browser === undefined &&
    (query.target === "webgl-glsl" || query.target === "webgpu-wgsl")
  )
    return [];
  const sources = new Map(library.sources.map((source) => [source.id, source]));
  return library
    .query({ ...query, approvedOnly: true, evidence: "tested" })
    .filter(({ card, warnings }) => {
      const technical = card.sources.filter(({ role }) => role !== "history");
      const implemented =
        technical.length > 0 &&
        technical.every(({ id }) => {
          const how = sources.get(id)?.checked.how;
          return how === "page-read" || how === "package-source";
        });
      return (
        implemented &&
        (query.browser !== undefined || card.needs.length === 0) &&
        (query.library !== undefined || card.versions.length === 0) &&
        !warnings.some((warning) =>
          /not supported|partly supported|unknown|nothing is recorded|conflicting documentation/i.test(
            warning,
          ),
        )
      );
    });
}

export function reviewInventory(library: Library) {
  const available = new Map(library.query({}).map((entry) => [entry.card.id, entry]));
  const families = new Map<
    string,
    {
      total: number;
      tested: number;
      approved: number;
      unreviewed: number;
      disputed: number;
      outdated: number;
      withdrawn: number;
    }
  >();
  for (const card of library.cards) {
    const row = families.get(card.family) ?? {
      total: 0,
      tested: 0,
      approved: 0,
      unreviewed: 0,
      disputed: 0,
      outdated: 0,
      withdrawn: 0,
    };
    row.total++;
    if (card.implementation.status === "tested") row.tested++;
    row[available.get(card.id)?.review ?? "withdrawn"]++;
    families.set(card.family, row);
  }
  return [...families]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([family, counts]) => ({ family, ...counts }));
}
