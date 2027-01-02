import { readFileSync } from "node:fs";
import { sha256, structuredDigest } from "../../contracts/src/index.ts";
import { frameGeometry } from "../../visual-program/src/reference.ts";
import {
  inspectProgram,
  programDigest,
  type VisualProgram,
} from "../../visual-program/src/program.ts";

export const TARGETS = {
  canvas: "canvas2d-v1",
  p5: "p5-1.11.13",
  svg: "svg-1.1",
  three: "three-0.188.0",
} as const;
export type Target = keyof typeof TARGETS;

export interface TargetProfile {
  readonly target: Target;
  readonly revision: string;
  readonly frame?: number;
  /** A versioned, compiler-authored Three.js shader. */
  readonly shader?: "flat-glsl/v1";
  /** Reviewed local standalone vendor bytes. The emitter does not load a path or URL. */
  readonly library?: { readonly digest: string; readonly source: string };
}

export interface SourceSpan {
  readonly id: string;
  readonly kind: "node" | "control";
  readonly file: string;
  readonly line: number;
}

const KERNEL = readFileSync(
  new URL("../../visual-program/src/kernel.mjs", import.meta.url),
  "utf8",
);

function graphSource(program: VisualProgram) {
  const keys = {
    version: program.version,
    width: program.width,
    height: program.height,
    frames: program.frames,
    fps: program.fps,
    seed: program.seed,
    background: program.background,
    palette: program.palette,
  };
  const lines = [
    "// Editable v1 visual program. Bounds are declared beside each control.",
    "export const program = {",
  ];
  for (const [key, value] of Object.entries(keys))
    lines.push(`  ${key}: ${JSON.stringify(value)},`);
  const spans: SourceSpan[] = [];
  lines.push("  controls: [");
  for (const { name, unit, minimum, maximum, value, locked } of program.controls) {
    spans.push({ id: name, kind: "control", file: "program.mjs", line: lines.length + 1 });
    lines.push(`    ${JSON.stringify({ name, unit, minimum, maximum, value, locked })},`);
  }
  lines.push("  ],", "  nodes: [");
  for (const { id, op, inputs, args, stream } of program.nodes) {
    spans.push({ id, kind: "node", file: "program.mjs", line: lines.length + 1 });
    lines.push(`    ${JSON.stringify({ id, op, inputs, args, stream })},`);
  }
  lines.push("  ],", `  output: ${JSON.stringify(program.output)},`, "};");
  return { source: lines.join("\n") + "\n", spans };
}

const PLAYER = `import { program } from "./program.mjs";
import { evaluate } from "./kernel.mjs";

const surface = document.querySelector("#surface");
const scrubber = document.querySelector("#frame");
scrubber.max = String(program.frames - 1);
const pointer = { x: 0.5, y: 0.5 };
let frame = 0;
const marks = () => evaluate(program, frame, pointer).get(program.output);
function attach(canvas, draw) {
  scrubber.addEventListener("input", () => {
    frame = Number(scrubber.value);
    draw();
  });
  if (program.nodes.some(({ op }) => op === "pointer")) {
    canvas.addEventListener("pointermove", (event) => {
      const area = canvas.getBoundingClientRect();
      pointer.x = Math.min(1, Math.max(0, (event.clientX - area.left) / area.width));
      pointer.y = Math.min(1, Math.max(0, (event.clientY - area.top) / area.height));
      draw();
    });
  }
}
`;
const CANVAS = `
const canvas = document.createElement("canvas");
canvas.width = program.width;
canvas.height = program.height;
surface.append(canvas);
const ctx = canvas.getContext("2d");
if (!ctx) throw new Error("canvas_2d_unavailable");
function draw() {
  ctx.globalAlpha = 1;
  ctx.fillStyle = program.background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const { x, y, radius, alpha, ink } of marks()) {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = program.palette[ink];
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
  }
}
attach(canvas, draw);
draw();
`;
const P5 = `
if (typeof window.p5 !== "function") throw new Error("p5_dependency_unavailable");
new window.p5((p) => {
  p.setup = () => {
    const canvas = p.createCanvas(program.width, program.height);
    p.pixelDensity(1);
    p.noLoop();
    attach(canvas.elt, () => p.redraw());
  };
  p.draw = () => {
    p.background(program.background);
    p.noStroke();
    for (const { x, y, radius, alpha, ink } of marks()) {
      const paint = p.color(program.palette[ink]);
      paint.setAlpha(255 * alpha);
      p.fill(paint);
      p.circle(x, y, radius * 2);
    }
  };
}, surface);
`;
const threePlayer = (materialSource: string) => `
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(program.width, program.height);
renderer.setPixelRatio(1);
surface.append(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(program.background);
const camera = new THREE.OrthographicCamera(
  -program.width / 2, program.width / 2, program.height / 2, -program.height / 2, 0.1, 2000,
);
camera.position.z = 1000;
const layer = new THREE.Group();
scene.add(layer);
const geometry = new THREE.CircleGeometry(1, 24);
function draw() {
  for (const child of [...layer.children]) {
    layer.remove(child);
    child.material.dispose();
  }
  marks().forEach(({ x, y, z, radius, alpha, ink }, index) => {
${materialSource}
    const circle = new THREE.Mesh(geometry, material);
    circle.position.set(x - program.width / 2, program.height / 2 - y, z);
    circle.scale.setScalar(radius);
    circle.renderOrder = index;
    layer.add(circle);
  });
  renderer.render(scene, camera);
}
attach(renderer.domElement, draw);
draw();
`;
const SHADER = `// Editable flat-colour GLSL for Three.js ShaderMaterial.
export const vertexShader = \`
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
\`;
export const fragmentShader = \`
uniform vec3 inkColor;
uniform float markOpacity;
void main() {
  gl_FragColor = vec4(inkColor, markOpacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
\`;
`;

const SHADER_MATERIAL = `    const material = new THREE.ShaderMaterial({
      vertexShader, fragmentShader, transparent: true, depthTest: false, depthWrite: false,
      uniforms: {
        inkColor: { value: new THREE.Color(program.palette[ink]) },
        markOpacity: { value: alpha },
      },
    });`;
const BASIC_MATERIAL = `    const material = new THREE.MeshBasicMaterial({
      color: program.palette[ink], opacity: alpha, transparent: true, depthTest: false, depthWrite: false,
    });`;

const entry = (p5: boolean) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Editable visual program</title>
<label>Frame <input id="frame" type="range" min="0" value="0"></label>
<main id="surface"></main>
${p5 ? '<script src="./vendor/p5.js"></script>\n' : ""}<script type="module" src="./player.mjs"></script>
</html>
`;

export function compileProject(
  input: VisualProgram,
  profile: TargetProfile,
  allowLibrary?: (target: Target, revision: string, digest: string) => boolean,
) {
  const { program: inspected, estimate } = inspectProgram(input);
  const { target, revision, frame, library, shader } = profile;
  const vendorSource = library?.source;
  const vendorDigest = library?.digest;
  const block = (reason: string) => ({ status: "blocked" as const, reason, target });
  if (!Object.hasOwn(TARGETS, target) || TARGETS[target] !== revision)
    return block("unsupported_target_profile");
  if (shader !== undefined && ((shader as unknown) !== "flat-glsl/v1" || target !== "three"))
    return block("unsupported_shader_profile");
  if (
    frame !== undefined &&
    (!Number.isSafeInteger(frame) || frame < 0 || frame >= inspected.frames)
  ) {
    return block("invalid_frame");
  }
  const moving = inspected.nodes.some(({ op }) =>
    ["animate", "flow", "cells", "feedback", "pointer"].includes(op),
  );
  if (target === "svg" && moving && frame === undefined) return block("choose_static_svg_frame");
  const needsLibrary = target === "p5" || target === "three";
  if (!needsLibrary && library !== undefined) return block("unexpected_dependency");
  if (
    library !== undefined &&
    (typeof vendorSource !== "string" ||
      typeof vendorDigest !== "string" ||
      Buffer.byteLength(vendorSource) > 2_500_000 ||
      sha256(vendorSource) !== vendorDigest)
  )
    return block("dependency_digest_mismatch");
  // The host may re-enter through its review callback. Keep emitted graph and vendor bytes fixed.
  const program = structuredClone(inspected);
  if (
    vendorDigest !== undefined &&
    (allowLibrary?.(target, revision, vendorDigest) as unknown) !== true
  ) {
    return block("dependency_not_reviewed");
  }
  const { spans, source } = graphSource(program);
  const graph = programDigest(program);
  const files: Record<string, string> = { "program.mjs": source };
  const losses: string[] = [];
  let entrypoint: string;
  if (target === "svg") {
    entrypoint = "art.svg";
    const { marks } = frameGeometry(program, frame ?? 0);
    if (moving) losses.push("static_frame_only");
    const decimal = (n: number) => Number(n.toFixed(5));
    files[entrypoint] = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${program.width}" height="${program.height}" viewBox="0 0 ${program.width} ${program.height}">`,
      `  <rect width="100%" height="100%" fill="${program.background}" />`,
      ...marks.map(
        ({ x, y, radius, ink, alpha }) =>
          `  <circle cx="${decimal(x)}" cy="${decimal(y)}" r="${decimal(radius)}" fill="${program.palette[ink] ?? program.background}" opacity="${decimal(alpha)}" />`,
      ),
      "</svg>",
      "",
    ].join("\n");
  } else {
    entrypoint = "index.html";
    files[entrypoint] = entry(target === "p5");
    files["kernel.mjs"] = KERNEL;
    files["player.mjs"] =
      target === "canvas"
        ? PLAYER + CANVAS
        : target === "p5"
          ? PLAYER + P5
          : 'import * as THREE from "./vendor/three.mjs";\n' +
            (shader ? 'import { vertexShader, fragmentShader } from "./flat-shader.mjs";\n' : "") +
            PLAYER +
            threePlayer(shader ? SHADER_MATERIAL : BASIC_MATERIAL);
    if (shader) files["flat-shader.mjs"] = SHADER;
  }
  const vendor = target === "p5" ? "vendor/p5.js" : "vendor/three.mjs";
  if (vendorSource !== undefined) files[vendor] = vendorSource;
  files["README.md"] = [
    "# Editable visual program",
    "",
    "Adjust controls in program.mjs. Use the frame slider in dynamic projects.",
    "Keep locked controls and the declared seed streams when revising this work.",
    target === "svg"
      ? "Recompile to update the static SVG after editing the program."
      : "Serve these files locally with reviewed dependencies before previewing.",
    needsLibrary ? `This profile expects the reviewed local library at ${vendor}.` : "",
    "",
  ].join("\n");
  const digest = structuredDigest("creative-compiler/v1/project", { graph, target, files });
  return {
    status: "compiled" as const,
    target,
    entrypoint,
    captureFrame: target === "svg" ? (frame ?? 0) : null,
    digest,
    graph,
    estimate,
    files,
    spans,
    losses,
    dependency:
      needsLibrary && !library ? ("missing_offline_library" as const) : ("complete" as const),
  };
}

export type Compiled = Extract<ReturnType<typeof compileProject>, { status: "compiled" }>;

/** Match unchanged base lines uniquely before applying new generated lines across artist insertions. */
function mergeInsertions(
  base: readonly string[],
  local: readonly string[],
  generated: readonly string[],
) {
  if (local.length <= base.length || generated.length !== base.length) return null;
  const left: number[] = [];
  let cursor = 0;
  for (const line of base) {
    const found = local.indexOf(line, cursor);
    if (found < 0) return null;
    left.push(found);
    cursor = found + 1;
  }
  const merged = [...local];
  cursor = local.length - 1;
  for (let i = base.length - 1; i >= 0; i--) {
    const line = base[i];
    if (line === undefined) return null;
    const found = local.lastIndexOf(line, cursor);
    const replacement = generated[i];
    if (found < 0 || replacement === undefined) return null;
    if (line !== replacement) {
      if (found !== left[i]) return null;
      merged[found] = replacement;
    }
    cursor = found - 1;
  }
  return merged.join("\n");
}

/** Keep disjoint manual source changes. Ambiguous line movement reports a conflict. */
export function reconcileSource(
  base: Compiled,
  edited: Readonly<Record<string, string>>,
  regenerated: Compiled,
) {
  if (base.target !== regenerated.target) throw new Error("target_changed");
  const merged = new Map(Object.entries(edited));
  const conflicts: string[] = [];
  for (const [path, generated] of Object.entries(regenerated.files)) {
    const before = base.files[path],
      local = edited[path];
    if (local === before || local === generated) {
      merged.set(path, generated);
      continue;
    }
    if (before === generated) continue;
    if (before === undefined || local === undefined) {
      conflicts.push(path);
      continue;
    }
    const ancestor = before.split("\n"),
      ours = local.split("\n"),
      theirs = generated.split("\n");
    if (ancestor.length !== ours.length) {
      const withInsertions = mergeInsertions(ancestor, ours, theirs);
      if (withInsertions === null) conflicts.push(path);
      else merged.set(path, withInsertions);
      continue;
    }
    if (
      ancestor.length !== theirs.length ||
      ancestor.some((line, i) => line !== ours[i] && line !== theirs[i] && ours[i] !== theirs[i])
    ) {
      conflicts.push(path);
      continue;
    }
    merged.set(
      path,
      ancestor.map((line, i) => (ours[i] === line ? theirs[i] : ours[i])).join("\n"),
    );
  }
  for (const path of Object.keys(base.files)) {
    if (Object.hasOwn(regenerated.files, path)) continue;
    if (edited[path] === base.files[path]) merged.delete(path);
    else if (Object.hasOwn(edited, path)) conflicts.push(path);
  }
  const files = Object.fromEntries(merged);
  return conflicts.length
    ? { status: "conflict" as const, conflicts }
    : {
        status: "merged" as const,
        files,
        digest: structuredDigest("creative-compiler/v1/manual", {
          project: regenerated.digest,
          files,
        }),
      };
}
