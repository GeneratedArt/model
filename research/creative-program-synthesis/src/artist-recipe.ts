import {
  manifestDigest,
  type ArtworkManifest,
} from "../../../packages/artwork-manifest/src/index.ts";
import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import { verifyCompiledRecipe } from "../../../packages/creative-compiler/src/recipe.ts";
import { type ProgramIntent, synthesize } from "./synthesis.ts";

const structures = { flow: "current", fold: "folds", point_field: "constellation" } as const;
const palettes = {
  lagoon: ["#79e5ca", "#ffc889"],
  amber: ["#f1c784", "#9dcbf2"],
  mono: ["#ececec", "#a0a0a0"],
} as const;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
const whole = (value: unknown, min: number, max: number) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  !Object.is(value, -0) &&
  value >= min &&
  value <= max;

interface RecipeScope {
  readonly system: string;
  readonly release: string;
  readonly rights: string;
  readonly modelArtifact: string;
  readonly recipe: string;
  readonly budgetMs: number;
}

/**
 * The Python registry emits a proposal. A separate TS host decides whether its exact release and
 * rights apply to this evaluation. A verified draft manifest can then be attached as evidence.
 */
export function admitArtistRecipe(
  json: string,
  intent: ProgramIntent,
  authorize: (scope: RecipeScope) => boolean,
  manifest?: ArtworkManifest,
) {
  const refuse = (reason: string) => ({ status: "refused" as const, reason });
  if (json.length > 4096) return refuse("invalid_recipe");
  let record: unknown;
  try {
    record = JSON.parse(json);
  } catch {
    return refuse("invalid_recipe");
  }
  if (!isPlainObject(record) || Object.keys(record).length !== 18) return refuse("invalid_recipe");
  const {
    schema_version,
    evidence_class,
    method,
    artist_system,
    release_digest,
    model_artifact,
    rights_digest,
    purpose,
    engine,
    engine_version,
    seed,
    parameters,
    output,
    budget_ms,
    structure,
    recipe_digest,
    manifest_digest,
    artist_review,
  } = record;
  if (
    schema_version !== 1 ||
    evidence_class !== "synthetic" ||
    (method !== "deterministic" && method !== "injected_fixture") ||
    typeof artist_system !== "string" ||
    !/^[a-z][a-z0-9-]{0,47}$/u.test(artist_system) ||
    !digest(release_digest) ||
    !digest(model_artifact) ||
    !digest(rights_digest) ||
    !digest(recipe_digest) ||
    purpose !== "evaluate" ||
    manifest_digest !== null ||
    artist_review !== "pending" ||
    typeof engine !== "string" ||
    typeof engine_version !== "string" ||
    typeof budget_ms !== "number" ||
    !whole(budget_ms, 1, 30000) ||
    !whole(seed, 0, 0xffffffff) ||
    !isPlainObject(parameters) ||
    Object.keys(parameters).length !== 2 ||
    !isPlainObject(output) ||
    Object.keys(output).length !== 2 ||
    !whole(output["width"], 8, 512) ||
    !whole(output["height"], 8, 512) ||
    !whole(parameters["density"], 1, 240) ||
    typeof parameters["palette"] !== "string" ||
    !Object.hasOwn(palettes, parameters["palette"]) ||
    typeof structure !== "string" ||
    !Object.hasOwn(structures, structure)
  )
    return refuse("invalid_recipe");
  const body = {
    schema_version,
    evidence_class,
    method,
    artist_system,
    release_digest,
    model_artifact,
    rights_digest,
    purpose,
    engine,
    engine_version,
    seed,
    parameters,
    output,
    budget_ms,
    structure,
  };
  if (structuredDigest("artist-recipe/v1", body) !== recipe_digest)
    return refuse("recipe_digest_mismatch");
  const palette = palettes[parameters["palette"] as keyof typeof palettes];
  if (
    engine !== intent.target ||
    engine_version !== TARGETS[intent.target] ||
    seed !== intent.seed ||
    parameters["density"] !== intent.density ||
    output["width"] !== intent.width ||
    output["height"] !== intent.height ||
    intent.palette.length !== palette.length ||
    palette.some((colour, i) => colour !== intent.palette[i])
  )
    return refuse("recipe_scope_differs");
  const approvedIntent = structuredClone(intent);
  const scope = {
    system: artist_system,
    release: release_digest,
    rights: rights_digest,
    modelArtifact: model_artifact,
    recipe: recipe_digest,
    budgetMs: budget_ms,
  };
  if ((authorize({ ...scope }) as unknown) !== true) return refuse("recipe_scope_denied");

  const family = structures[structure as keyof typeof structures];
  const candidate = synthesize(approvedIntent, {
    authorize: () => true,
    propose: () => ({ family, finish: "warp" }),
  }).injectedCandidate;
  if (candidate === null) return refuse("unsupported_recipe_structure");
  if (manifest === undefined)
    return { status: "admitted" as const, scope, candidate, artistReview: "pending" as const };
  if (manifest.status !== "draft" || manifest.provenance.evidenceClass !== "synthetic")
    return refuse("manifest_outside_fixture_scope");
  const verified = verifyCompiledRecipe(manifest, candidate.program, {
    target: approvedIntent.target,
    revision: TARGETS[approvedIntent.target],
    ...(approvedIntent.target === "svg" ? { frame: 0 } : {}),
  });
  if (verified.status !== "verified") return verified;
  return {
    status: "bound" as const,
    scope,
    candidate,
    evidence: { ...verified, manifest: manifestDigest(manifest) },
    artistReview: "pending" as const,
  };
}
