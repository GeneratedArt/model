import { sha256 } from "../../../packages/contracts/src/index.ts";
import { AT, fixtureAuthority, grant, graph } from "../../../governance/art-inputs/test/support.ts";
import type { Purpose, RightsNode } from "../../../governance/rights/src/index.ts";
import type { DiscoveryAuthority, Release } from "../src/discovery.ts";

const tags = ["lattice", "recursion", "diffusion", "resonance", "dithering", "packing"];
const media = ["vector", "print", "canvas", "sculpture", "motion"];

const ref = (id: string) => ({ subject: id, digest: sha256(`original-${id}`) });
export function fixture(count: number) {
  const candidates: Release[] = Array.from({ length: count }, (_, n) => ({
    artist: `artist-${Math.floor(n / 3)}`,
    credit: "Synthetic artist credit",
    project: `project-${n}`,
    id: `release-${n}`,
    version: 1,
    source: `source-${n}`,
    title: `Study ${n}`,
    issuer: "fixture-issuer",
    consent: "public",
    techniques: n % 17 === 0 ? [] : [tags[n % tags.length]!],
    media: [media[n % media.length]!],
    accessFeatures: n % 2 === 0 ? ["reduced-motion"] : [],
    influences: [],
    artwork: ref(`artwork-${n}`),
    software: ref("fixture-software"),
    model: null,
    thumbnail: n < 8 ? ref(`preview-${n}`) : null,
  }));
  const nodes: RightsNode[] = [
    {
      digest: ref("fixture-software").digest,
      id: "fixture-software",
      kind: "dependency",
      material: "synthetic",
    },
    ...candidates.map(({ artwork }) => ({
      id: artwork.subject,
      digest: artwork.digest,
      kind: "artist-source" as const,
      material: "synthetic" as const,
    })),
    ...candidates.flatMap(({ thumbnail }) =>
      thumbnail === null
        ? []
        : [
            {
              id: thumbnail.subject,
              digest: thumbnail.digest,
              kind: "asset" as const,
              material: "synthetic" as const,
            },
          ],
    ),
  ];
  const policy = graph(
    nodes,
    nodes.map(({ id, kind }) =>
      grant(id, kind === "asset" ? ["display"] : ["index", "evaluate", "display"]),
    ),
  );
  const revoked = new Set<string>();
  let epoch = 1;
  const authority: DiscoveryAuthority = {
    graph: () => policy,
    journal: (at) => fixtureAuthority((ref) => !revoked.has(ref.subject), epoch)(at),
    grant: (asset, purpose) => ({
      subject: asset.subject,
      revision: asset.digest,
      purpose,
      scope: "artist-discovery",
      decision: "fixture-independent-decision",
    }),
  };
  return {
    candidates,
    policy,
    authority,
    revoke(id: string) {
      revoked.add(id);
      epoch++;
    },
    usage: { actor: null, at: AT, purpose: "index" as const },
  };
}

export const CONCEPTS = tags.flatMap((tag) =>
  media.map((medium) => ({
    text: `${tag} ${medium}`,
    label: (release: Release) =>
      release.techniques.includes(tag) ? (release.media.includes(medium) ? 2 : 1) : 0,
  })),
);

export function setPurpose(
  policy: ReturnType<typeof fixture>["policy"],
  id: string,
  permits: Purpose[],
) {
  const selected = policy.grants.find(({ subject }) => subject === id);
  if (selected === undefined) throw new Error("unknown synthetic grant");
  selected.permits = permits;
}
