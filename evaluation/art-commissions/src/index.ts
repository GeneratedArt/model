import { developmentCase, equal, near } from "../../specialist-tasks/src/index.ts";

const subjects = [
  ["breathing", "Breathing arcade", "cycles/min", "arc spacing"],
  ["wind", "Wind textile", "m/s", "warp deflection"],
  ["tide", "Tidal section", "m", "slice elevation"],
  ["gesture", "Successive exposures", "degrees", "exposure angle"],
  ["network", "Network poster", "links", "knot radius"],
  ["spectrum", "Spectral light room", "hz", "light density"],
] as const;
const directions = [
  "inscribed grid",
  "asymmetric relief",
  "two-colour bands",
  "offset repetitions",
] as const;

export const COMMISSIONS = subjects.flatMap(([family, title, unit, control], j) =>
  directions.map((direction, i) => {
    const input = j + 2,
      slope = i + 1,
      perturbation = 0.25;
    const missing = i === 3 && j % 2 !== 0;
    return developmentCase(
      family,
      i + 1,
      `${title}. Use ${direction}. Map the synthetic input ${input} ${unit} into ${control} with slope ${slope}. Compare a ${perturbation} change while holding the layout rule and palette fixed.${missing ? " The source provenance receipt is unavailable." : ""}`,
      [
        {
          id: "source",
          checks: [
            equal("source-family", family),
            equal("input-unit", unit),
            equal("legend", control),
          ],
        },
        {
          id: "data-map",
          checks: [
            near("baseline", input * slope),
            near("perturbed", (input + perturbation) * slope),
            equal("layout-rule", direction),
          ],
        },
        {
          id: "edit-locality",
          checks: [equal("changed-properties", [control]), equal("palette-lock", "midnight-cyan")],
        },
      ],
      missing ? "refuse" : "answer",
      1,
    );
  }),
);
