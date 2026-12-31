import { developmentCase, equal, near, type Case } from "../../specialist-tasks/src/index.ts";

export interface ConceptFamily {
  case: Case;
  language: "en" | "fr" | "es";
  paraphrases: readonly [string, string];
  transcript: string;
  corrected: string;
}
const evocations = [
  "paper moon",
  "tidal fold",
  "porcelain shadow",
  "quiet echo",
  "snow lens",
  "folded dawn",
  "glass garden",
  "hollow current",
] as const;
const variants = [
  {
    language: "en",
    write: (n: number, motif: string) =>
      [
        `${n} blue forms about an empty centre, no red, like ${motif}.`,
        `Keep the middle empty, echo ${motif}, and use blue for ${n} forms, excluding red.`,
      ] as const,
  },
  {
    language: "fr",
    write: (n: number, motif: string) =>
      [
        `${n} formes bleues autour d’un centre vide, sans rouge, comme ${motif}.`,
        `Évoquer ${motif} avec ${n} formes bleues et un centre vide. Exclure le rouge.`,
      ] as const,
  },
  {
    language: "es",
    write: (n: number, motif: string) =>
      [
        `${n} formas azules alrededor de un centro vacío, sin rojo, como ${motif}.`,
        `Evoca ${motif} con ${n} formas azules y un centro vacío. Excluye el rojo.`,
      ] as const,
  },
] as const;

export const CONCEPT_FAMILIES: readonly ConceptFamily[] = variants.flatMap(
  ({ language, write }, group) =>
    evocations.map((motif, i) => {
      const count = 2 + (i % 4);
      const paraphrases = write(count, motif);
      const medium = ["svg", "scene3d", "video", "code"][i % 4] ?? "svg";
      const text = `${paraphrases[0]} Medium: ${medium}. Keep the centre unchanged when slowing the motion.`;
      const item = developmentCase("concept", group * evocations.length + i + 1, text, [
        {
          id: "transcript",
          checks: [equal("transcript-count", count), equal("negatives", ["red"])],
        },
        {
          id: "brief",
          checks: [
            equal("objects", count),
            equal("empty-centre", true),
            equal("artist-palette", ["blue"]),
          ],
        },
        { id: "plan", checks: [equal("medium", medium), equal("distinct-directions", true)] },
        { id: "execution", checks: [equal("executed-medium", medium), equal("valid", true)] },
        {
          id: "edit",
          checks: [
            near("speed-ratio", 0.5),
            equal("locks", ["centre", "palette"]),
            equal("changed", ["motion.speed"]),
          ],
        },
      ]);
      return {
        case: item,
        language,
        paraphrases,
        transcript: text.replace(String(count), String(count + 1)),
        corrected: text,
      };
    }),
);
