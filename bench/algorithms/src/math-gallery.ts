/** Compose original mathematical studies and their editable proof into a local gallery. */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPlainObject, sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { MATH_METHODS, planMathStudy, type MathMethod, type MappedSample } from "./math-plan.ts";
import { renderMathStudy } from "./math-render.ts";
import { fixtureRequest, fixtureSelection } from "./math-fixtures.ts";

const [directory, ...selected] = process.argv.slice(2);
if (
  !directory ||
  selected.length > Object.keys(MATH_METHODS).length ||
  new Set(selected).size !== selected.length ||
  selected.some((method) => !Object.hasOwn(MATH_METHODS, method))
)
  throw new Error("expected_new_directory_and_optional_builtin_methods");
const methods = (selected.length ? selected : Object.keys(MATH_METHODS)) as MathMethod[];
function mappedFixture(): MappedSample {
  const script = fileURLToPath(
    new URL("../../../apps/concept-studio/src/sensor_fixture.py", import.meta.url),
  );
  const result = spawnSync("python3", ["-I", "-B", script], {
    input: "[1,3,5,3,1,2,4,2]",
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 64_000,
  });
  if (result.status !== 0) throw new Error("mapped_original_fixture_unavailable");
  const trace: unknown = JSON.parse(result.stdout);
  if (!isPlainObject(trace) || !Array.isArray(trace["phase"]))
    throw new Error("invalid_fixture_mapping");
  const point: unknown = trace["phase"][3];
  if (!isPlainObject(point) || typeof point["value"] !== "number")
    throw new Error("invalid_fixture_sample");
  return {
    sourceDigest: sha256(result.stdout),
    sample: 3,
    unit: "normalized",
    purpose: "artwork-transform",
    value: point["value"],
  };
}

const sample = methods.includes("pavilion") ? mappedFixture() : undefined;
const sampleDigest = sample ? structuredDigest("math-art/v1/reviewed-sample", sample) : null;
const authorizesSample = (tested: MappedSample) =>
  sampleDigest === structuredDigest("math-art/v1/reviewed-sample", tested);
const artifacts = new Map<string, Uint8Array>();
const receipts = [];
const thumbs: { method: MathMethod; path: string }[] = [];
const signal = new AbortController().signal;
for (const method of methods) {
  const request = {
    ...fixtureRequest(method),
    ...(method === "pavilion" && sample ? { binding: { control: "openness", sample } } : {}),
  };
  const selection = fixtureSelection(method);
  const plan = planMathStudy(selection, request, authorizesSample);
  const run = renderMathStudy(
    selection,
    request,
    plan.digest,
    (candidate) => candidate.digest === plan.digest,
    signal,
    authorizesSample,
  );
  for (const [name, bytes] of run.files) artifacts.set(`${method}/${name}`, bytes);
  const preview = run.entrypoint.endsWith(".glb")
    ? ["section.svg", "coverage.png"].find((file) => run.files.has(file))
    : run.entrypoint;
  if (preview) thumbs.push({ method, path: `${method}/${preview}` });
  receipts.push({ ...run.evidence, entrypoint: `${method}/${run.entrypoint}` });
}
mkdirSync(directory);
for (const method of methods) mkdirSync(join(directory, method));
for (const [name, bytes] of artifacts) writeFileSync(join(directory, name), bytes, { flag: "wx" });

let galleryDigest = null;
if (thumbs.length > 0) {
  const rows = Math.ceil(thumbs.length / 2);
  const tiles = thumbs.map(({ method, path }, index) => {
    const centred = thumbs.length % 2 === 1 && index === thumbs.length - 1;
    const x = centred ? 210 : (index % 2) * 400 + 10;
    const y = Math.floor(index / 2) * 234 + 10;
    const title =
      method.replaceAll("-", " ") +
      (path.endsWith("coverage.png") ? " · orthographic coverage" : "");
    return `<g id="${method}"><text x="${x + 12}" y="${y + 207}" fill="#bdcbd3" font-size="13">${title}</text><image x="${x}" y="${y}" width="380" height="190" href="${path}" /></g>`;
  });
  const gallery = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="${rows * 234}" viewBox="0 0 800 ${rows * 234}"><title>Mathematical Studies</title><rect width="100%" height="100%" fill="#13202b"/>${tiles.join("")}</svg>\n`;
  writeFileSync(join(directory, "gallery.svg"), gallery, { flag: "wx" });
  galleryDigest = sha256(gallery);
}
const revision = spawnSync("git", ["rev-parse", "HEAD"], {
  cwd: fileURLToPath(new URL(".", import.meta.url)),
  encoding: "utf8",
});
writeFileSync(
  join(directory, "evidence.json"),
  JSON.stringify(
    {
      version: 1,
      evidenceClass: "synthetic",
      revision: revision.status === 0 ? revision.stdout.trim() : null,
      gallery: galleryDigest,
      receipts,
    },
    null,
    2,
  ) + "\n",
  { flag: "wx" },
);
