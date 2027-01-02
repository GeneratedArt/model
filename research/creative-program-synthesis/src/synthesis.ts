import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { loadLibrary } from "../../../knowledge/creative/src/index.ts";
import { type Target } from "../../../packages/creative-compiler/src/compiler.ts";
import {
  inspectProgram,
  programDigest,
  type Control,
  type VisualNode,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import { observeComposition } from "./observations.ts";

export interface ProgramIntent {
  readonly version: 1;
  readonly briefDigest: string;
  readonly target: Target;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
  readonly seed: number;
  readonly palette: readonly string[];
  readonly arrangement: "current" | "constellation" | "contours" | "folds";
  readonly motion: boolean;
  readonly fixedFocus: boolean;
  readonly density: number;
  readonly lockedDensity: boolean;
}

const families = {
  current: {
    op: "flow",
    source: [12, 4],
    expression: "sample an evolving vector field and integrate short traces",
  },
  constellation: {
    op: "scatter",
    source: [0.83, 2.8],
    expression: "sample seeded clusters and thin the peripheral marks",
  },
  contours: {
    op: "distance",
    source: [19, 3.5],
    expression: "sample a signed-distance band with a hollow centre",
  },
  folds: {
    op: "grammar",
    source: [32, 18],
    expression: "repeat and rotate a bounded branching production",
  },
} as const;

type Family = keyof typeof families;
type Finish = "plain" | "warp" | "echo";
type Stage =
  | { readonly kind: "warp"; readonly strengthPx: number }
  | { readonly kind: "echo"; readonly spacingPx: number; readonly copies: number };
interface Structure {
  readonly family: Family;
  readonly finish: Finish;
  readonly composition?: readonly Stage[];
}
type ModelPort = {
  readonly authorize: (intent: ProgramIntent) => boolean;
  readonly propose: (intent: ProgramIntent) => unknown;
};
export interface Candidate {
  readonly program: VisualProgram;
  readonly structure: Structure;
  readonly method:
    | "deterministic_template"
    | "deterministic_composition"
    | "only_reviewed_method"
    | "injected_proposal";
  readonly rationale: readonly { readonly node: string; readonly source: string }[];
  readonly metrics: {
    readonly visiblePixels: readonly number[];
    readonly moving: boolean;
    readonly work: number;
  };
  readonly digest: string;
}

const id = (v: unknown) => typeof v === "string" && Object.hasOwn(families, v);
const finishes: readonly string[] = ["plain", "warp", "echo"];

export function readIntent(intent: ProgramIntent): ProgramIntent {
  const keys = [
    "version",
    "briefDigest",
    "target",
    "width",
    "height",
    "frames",
    "seed",
    "palette",
    "arrangement",
    "motion",
    "fixedFocus",
    "density",
    "lockedDensity",
  ];
  if (
    !isPlainObject(intent) ||
    Object.keys(intent).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(intent, key)) ||
    (intent.version as unknown) !== 1 ||
    !id(intent.arrangement) ||
    !["canvas", "svg", "p5", "three"].includes(intent.target) ||
    typeof intent.briefDigest !== "string" ||
    intent.briefDigest.length !== 71 ||
    ![intent.width, intent.height].every((n) => Number.isSafeInteger(n) && n >= 8 && n <= 512) ||
    !Number.isSafeInteger(intent.frames) ||
    intent.frames < 1 ||
    intent.frames > 1200 ||
    !Number.isSafeInteger(intent.seed) ||
    intent.seed < 0 ||
    intent.seed > 0xffffffff ||
    !Array.isArray(intent.palette) ||
    intent.palette.length === 0 ||
    intent.palette.length > 8 ||
    !Array.from(intent.palette).every(
      (colour: unknown) =>
        typeof colour === "string" && colour.length === 7 && /^#[a-f0-9]{6}$/u.test(colour),
    ) ||
    !/^sha256:[a-f0-9]{64}$/u.test(intent.briefDigest) ||
    !Number.isSafeInteger(intent.density) ||
    intent.density < 4 ||
    intent.density > 24 ||
    typeof intent.motion !== "boolean" ||
    typeof intent.fixedFocus !== "boolean" ||
    typeof intent.lockedDensity !== "boolean"
  )
    throw new Error("invalid_synthesis_intent");
  if (intent.motion && (intent.target === "svg" || intent.frames < 4))
    throw new Error("motion_target_incompatible");
  return structuredClone(intent);
}

function decodeProposal(value: unknown): Structure | null {
  if (!isPlainObject(value)) return null;
  if (
    Object.keys(value).length === 2 &&
    id(value["family"]) &&
    typeof value["finish"] === "string" &&
    finishes.includes(value["finish"])
  )
    return { family: value["family"] as Family, finish: value["finish"] as Finish };
  if (
    Object.keys(value).length !== 3 ||
    value["version"] !== 2 ||
    !id(value["geometry"]) ||
    !Array.isArray(value["operators"]) ||
    value["operators"].length > 2
  )
    return null;
  const composition: Stage[] = [];
  for (const stage of value["operators"] as unknown[]) {
    if (!isPlainObject(stage) || composition.some(({ kind }) => kind === stage["kind"]))
      return null;
    if (
      stage["kind"] === "warp" &&
      Object.keys(stage).length === 2 &&
      typeof stage["strengthPx"] === "number" &&
      Number.isSafeInteger(stage["strengthPx"]) &&
      stage["strengthPx"] >= 2 &&
      stage["strengthPx"] <= 24
    ) {
      composition.push({ kind: "warp", strengthPx: stage["strengthPx"] });
      continue;
    }
    if (
      stage["kind"] === "echo" &&
      Object.keys(stage).length === 3 &&
      typeof stage["spacingPx"] === "number" &&
      Number.isSafeInteger(stage["spacingPx"]) &&
      stage["spacingPx"] >= 2 &&
      stage["spacingPx"] <= 12 &&
      typeof stage["copies"] === "number" &&
      Number.isSafeInteger(stage["copies"]) &&
      stage["copies"] >= 2 &&
      stage["copies"] <= 4
    ) {
      composition.push({ kind: "echo", spacingPx: stage["spacingPx"], copies: stage["copies"] });
      continue;
    }
    return null;
  }
  return { family: value["geometry"] as Family, finish: "plain", composition };
}

function construct(
  intent: ProgramIntent,
  structure: Structure,
  method: Candidate["method"],
): Candidate {
  const selected = families[structure.family];
  const density: Control = {
    name: "density",
    unit: "count",
    minimum: 4,
    maximum: 24,
    value: intent.density,
    locked: intent.lockedDensity,
  };

  const controls: Control[] = [density];
  let marksOp: VisualNode;
  if (structure.family === "contours") {
    // The approved density stays in the separate accent layer.
    marksOp = {
      id: "contours",
      op: "distance",
      inputs: [],
      args: [5, ...selected.source],
      stream: null,
    };
  } else if (structure.family === "folds") {
    marksOp = {
      id: "grammar",
      op: "grammar",
      inputs: [],
      args: [4, ...selected.source],
      stream: null,
    };
  } else
    marksOp = {
      id: "sample",
      op: selected.op,
      inputs: [],
      args: [{ control: "density" }, ...selected.source],
      stream: "primary",
    };

  const nodes: VisualNode[] = [marksOp];
  let tip = marksOp.id;
  const rationale: { node: string; source: string }[] = [
    { node: tip, source: selected.expression },
  ];
  if (structure.family === "contours" || structure.family === "folds") {
    nodes.push({
      id: "accents",
      op: "scatter",
      inputs: [],
      args: [{ control: "density" }, 0.6, 1.4],
      stream: "accent",
    });
    nodes.push({ id: "layered", op: "blend", inputs: [tip, "accents"], args: [], stream: null });
    rationale.push({
      node: "accents",
      source: "Keep the approved density as a separately editable accent population.",
    });
    tip = "layered";
  }
  const stages =
    structure.composition ??
    (structure.finish === "warp"
      ? ([{ kind: "warp", strengthPx: 10 }] as const)
      : structure.finish === "echo"
        ? ([{ kind: "echo", spacingPx: 5, copies: 3 }] as const)
        : []);
  for (const stage of stages) {
    if (stage.kind === "warp") {
      controls.push({
        name: "deflection",
        unit: "px",
        minimum: 2,
        maximum: 24,
        value: stage.strengthPx,
        locked: false,
      });
      nodes.push({
        id: "deflect",
        op: "warp",
        inputs: [tip],
        args: [{ control: "deflection" }, 1.35, 18],
        stream: null,
      });
      tip = "deflect";
      rationale.push({
        node: tip,
        source: "Distort the contours without consuming the sampling stream.",
      });
    } else {
      if (structure.composition) {
        controls.push({
          name: "echo-spacing",
          unit: "px",
          minimum: 2,
          maximum: 12,
          value: stage.spacingPx,
          locked: false,
        });
      }
      nodes.push({
        id: "echo",
        op: "feedback",
        inputs: [tip],
        args: [
          stage.copies,
          structure.composition ? { control: "echo-spacing" } : stage.spacingPx,
          0.6,
        ],
        stream: null,
      });
      tip = "echo";
      rationale.push({ node: tip, source: "Use a finite sequence of fading echoes." });
    }
  }
  if (intent.motion) {
    controls.push({ name: "sway", unit: "px", minimum: 2, maximum: 28, value: 6, locked: false });
    nodes.push({
      id: "sway",
      op: "animate",
      inputs: [tip],
      args: [{ control: "sway" }, 1, 0],
      stream: null,
    });
    tip = "sway";
    rationale.push({ node: tip, source: "Move the outer composition on a fixed-step clock." });
  }
  nodes.push({ id: "ink", op: "material", inputs: [tip], args: [0, 0.86, 1], stream: null });
  tip = "ink";
  if (intent.fixedFocus) {
    nodes.push({ id: "anchor", op: "centre", inputs: [], args: [5], stream: null });
    nodes.push({
      id: "accent",
      op: "material",
      inputs: ["anchor"],
      args: [intent.palette.length - 1, 1, 1],
      stream: null,
    });
    nodes.push({ id: "composition", op: "blend", inputs: [tip, "accent"], args: [], stream: null });
    tip = "composition";
    rationale.push({
      node: "anchor",
      source: "Keep the approved focal centre fixed above outer motion.",
    });
  }
  nodes.push({ id: "output", op: "output", inputs: [tip], args: [], stream: null });
  const program: VisualProgram = {
    version: 1,
    width: intent.width,
    height: intent.height,
    frames: intent.frames,
    fps: 24,
    seed: intent.seed,
    background: "#111827",
    palette: intent.palette,
    controls,
    nodes,
    output: "output",
  };
  return {
    program,
    structure,
    method,
    rationale: nodes.map(
      ({ id: node, op }) =>
        rationale.find((entry) => entry.node === node) ?? {
          node,
          source: `Apply the ${op} operator to keep the graph editable and reproducible.`,
        },
    ),
    metrics: diagnose(program),
    digest: programDigest(program),
  };
}

function diagnose(program: VisualProgram) {
  const { frames, moving, work } = observeComposition(program);
  return { visiblePixels: frames.map(({ visible }) => visible), moving, work };
}

const compatible = (intent: ProgramIntent, structure: Structure) =>
  // Static requests use non-temporal sources and no temporal echo.
  intent.motion ||
  (structure.family !== "current" &&
    structure.finish !== "echo" &&
    !structure.composition?.some(({ kind }) => kind === "echo"));

function selectStructures(intent: ProgramIntent): Structure[] {
  const preferred = intent.arrangement;
  const fallbacks = (Object.keys(families) as Family[]).filter((family) => family !== preferred);
  const finishOrder: readonly Finish[] = intent.motion
    ? ["warp", "echo", "plain"]
    : ["warp", "plain"];
  const variants = finishOrder.flatMap((finish) =>
    [preferred, ...fallbacks].map((family) => ({ family, finish })),
  );
  const combined: Structure = {
    family: preferred,
    finish: "plain",
    composition: [
      { kind: "warp", strengthPx: 9 },
      { kind: "echo", spacingPx: 7, copies: 2 },
    ],
  };
  return (
    intent.motion ? [...variants.slice(0, 2), combined, ...variants.slice(2)] : variants
  ).filter((structure) => compatible(intent, structure));
}

/** One fixed structure. The comparison uses the same graph validator and renderer as search. */
export function templateCandidate(source: ProgramIntent): Candidate | null {
  const intent = readIntent(source);
  const structure = { family: intent.arrangement, finish: "plain" as const };
  if (!compatible(intent, structure)) return null;
  try {
    return construct(intent, structure, "deterministic_template");
  } catch {
    return null;
  }
}

export function synthesize(
  source: ProgramIntent,
  model?: ModelPort,
  reviewed = () =>
    loadLibrary().query({
      text: "field sampling recursion",
      approvedOnly: true,
      evidence: "tested",
    }),
) {
  const intent = readIntent(source);
  const retrieval = reviewed()
    .filter(({ review }) => review === "approved")
    .map(({ card, digest }) => ({ id: card.id, digest }));
  const structures = selectStructures(intent);
  const attempts: { structure: Structure; outcome: string; digest: string | null }[] = [];
  let injected: Structure | null = null;
  if (model !== undefined && (model.authorize(structuredClone(intent)) as unknown) === true) {
    try {
      const proposed = decodeProposal(model.propose(structuredClone(intent)));
      if (proposed && compatible(intent, proposed)) injected = proposed;
    } catch {
      /* An optional model failure leaves the deterministic search available. */
    }
  }
  const meaningful = (candidate: Candidate) =>
    candidate.metrics.visiblePixels.every((count) => count > 0) &&
    (!intent.motion || candidate.metrics.moving);
  const evaluate = (structure: Structure, method: Candidate["method"]) => {
    try {
      const candidate = construct(intent, structure, method);
      attempts.push({
        structure,
        outcome: meaningful(candidate) ? "generated" : "diagnostic_failed",
        digest: candidate.digest,
      });
      return meaningful(candidate) ? candidate : null;
    } catch (error) {
      attempts.push({ structure, outcome: "graph_or_resource_refused", digest: null });
      if (!(error instanceof Error)) throw error;
      return null;
    }
  };
  const candidates: Candidate[] = [];
  for (const structure of structures) {
    const chosen = evaluate(structure, "deterministic_composition");
    if (chosen) candidates.push(chosen);
    if (candidates.length === 3) break;
  }
  const injectedCandidate = injected ? evaluate(injected, "injected_proposal") : null;
  const methods: Readonly<Record<string, Family>> = {
    "signed-distance-box": "contours",
    "d0l-rewriting": "folds",
    "p5-seeded-random": "constellation",
  };
  const reviewedStructure = retrieval.flatMap(({ id: method }) => {
    const family = methods[method];
    if (family === undefined) return [];
    const structure = { family, finish: "plain" as const };
    return compatible(intent, structure) ? [structure] : [];
  })[0];
  const baseline =
    reviewedStructure === undefined ? null : evaluate(reviewedStructure, "only_reviewed_method");
  return {
    evidenceClass: "synthetic" as const,
    retrieval,
    baseline,
    candidates,
    attempts,
    injectedCandidate,
    proposal:
      model === undefined
        ? ("unavailable" as const)
        : injectedCandidate
          ? ("validated" as const)
          : ("refused" as const),
    intentDigest: structuredDigest("creative-synthesis/v1/intent", intent),
  };
}

/** One reversible structural repair for an otherwise valid composition with frozen outer motion. */
export function repairFrozenMotion(source: ProgramIntent, proposal: Candidate) {
  const intent = readIntent(source);
  const { program } = inspectProgram(proposal.program);
  const controls = program.controls.find(({ name }) => name === "density");
  if (
    programDigest(program) !== proposal.digest ||
    program.seed !== intent.seed ||
    program.width !== intent.width ||
    program.height !== intent.height ||
    program.frames !== intent.frames ||
    controls?.value !== intent.density ||
    controls.locked !== intent.lockedDensity ||
    JSON.stringify(program.palette) !== JSON.stringify(intent.palette)
  )
    throw new Error("repair_scope_mismatch");
  const original = diagnose(program);
  if (!intent.motion || original.moving || program.nodes.some(({ id }) => id === "repair-motion")) {
    return { status: "unchanged" as const, original };
  }
  const ink = program.nodes.find(({ id, op }) => id === "ink" && op === "material");
  const upstream = ink?.inputs[0];
  if (
    upstream === undefined ||
    (intent.fixedFocus && !program.nodes.some(({ id, op }) => id === "anchor" && op === "centre"))
  ) {
    return { status: "refused" as const, original };
  }
  const nodes = program.nodes.flatMap((node): VisualNode[] =>
    node !== ink
      ? [node]
      : [
          { id: "repair-motion", op: "animate", args: [5, 1, 0], stream: null, inputs: [upstream] },
          { ...node, inputs: ["repair-motion"] },
        ],
  );
  const repaired = { ...program, nodes };
  const metrics = diagnose(repaired);
  if (!metrics.moving || metrics.visiblePixels.some((pixels) => pixels === 0))
    return { status: "refused" as const, original };
  return { status: "repaired" as const, original, metrics, repaired, rollback: program };
}
