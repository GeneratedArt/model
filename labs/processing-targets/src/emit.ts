import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { portPlan, type DesktopTarget } from "../../../bench/creative-portability/src/port.ts";
import type { VisualProgram } from "../../../packages/visual-program/src/program.ts";
import { JAVA_KERNEL, PYTHON_KERNEL } from "./kernels.ts";

export const DESKTOP_VERSION = { processing: "4.4.10", py5: "0.10.8a0" } as const;

export function emitDesktop(source: VisualProgram, target: DesktopTarget, version: string) {
  const planned = portPlan(source, target);
  if (version !== DESKTOP_VERSION[target])
    return {
      status: "blocked" as const,
      reason: "target_version_mismatch",
      losses: planned.losses,
    };
  if (planned.status === "blocked")
    return { status: "blocked" as const, reason: "unsupported_operator", losses: planned.losses };
  const program = planned.program;
  const py = target === "py5";
  const lines = py
    ? ["import math", "import py5", "", "# Editable VisualProgram v1 controls"]
    : ["import java.util.ArrayList;", "", "// Editable VisualProgram v1 controls"];
  const headerLines = lines.length;
  const values = {
    WIDTH: program.width,
    HEIGHT: program.height,
    FRAMES: program.frames,
    FPS: program.fps,
    SEED: program.seed,
  };
  for (const [name, value] of Object.entries(values)) {
    lines.push(
      py
        ? `${name} = ${value}`
        : `final int ${name} = ${name === "SEED" ? `(int)${value}L` : value};`,
    );
  }
  const spans: { id: string; kind: "control" | "node"; line: number }[] = [];
  const controls = new Map<string, string>();
  for (const control of program.controls) {
    const id = `control_${control.name.replaceAll("-", "_")}`;
    controls.set(control.name, id);
    const description = `${control.unit}; range ${control.minimum}–${control.maximum}${control.locked ? "; artist locked" : ""}`;
    spans.push({ id: control.name, kind: "control", line: lines.length + 1 });
    lines.push(
      py
        ? `${id} = ${control.value}  # ${description}`
        : `double ${id} = ${control.value}; // ${description}`,
    );
  }
  const palette = program.palette.map((color) => `0xff${color.slice(1)}`).join(", ");
  const bg = `0xff${program.background.slice(1)}`;
  lines.push(py ? `PALETTE = [${palette}]` : `final int[] PALETTE = {${palette}};`);
  lines.push(py ? `GROUND = ${JSON.stringify(program.background)}` : `final int GROUND = ${bg};`);
  lines.push("", py ? PYTHON_KERNEL.trim() : JAVA_KERNEL.trim(), "");
  const lineOffset = lines.join("\n").split("\n").length - lines.length;
  const layers = new Map<string, string>();
  lines.push(
    py
      ? "def evaluate(frame, px, py):"
      : "ArrayList<Mark> evaluate(int frame, double px, double py) {",
  );
  lines.push(py ? "    phase = frame / FRAMES" : "  double phase = (double)frame / FRAMES;");
  for (const [index, node] of program.nodes.entries()) {
    const layer = `layer_${index}`;
    const args = node.args.map((arg) =>
      typeof arg === "number" ? String(arg) : controls.get(arg.control),
    );
    const input = node.inputs.map((id) => layers.get(id));
    const a = args.join(", ");
    const one = input[0];
    const rng = py
      ? `stream(SEED, ${JSON.stringify(node.stream)})`
      : `new Stream(SEED, ${JSON.stringify(node.stream)})`;
    let expression: string;
    switch (node.op) {
      case "centre":
        expression = py
          ? `[mark(WIDTH / 2, HEIGHT / 2, ${a})]`
          : `new ArrayList<Mark>(java.util.Arrays.asList(new Mark(WIDTH / 2.0, HEIGHT / 2.0, ${a})))`;
        break;
      case "stroke":
        expression = `${py ? "stroke" : "drawStroke"}(${a})`;
        break;
      case "scatter":
        expression = `scatter(${a}, ${rng})`;
        break;
      case "flow":
        expression = `flow(${a}, ${rng}, phase)`;
        break;
      case "warp":
        expression = `${py ? "warp" : "applyWarp"}(${one}, ${a})`;
        break;
      case "transform":
        expression = `${py ? "transform" : "applyTransform"}(${one}, ${a})`;
        break;
      case "animate":
        expression = `${py ? "animate" : "animateLayer"}(${one}, ${a}, phase)`;
        break;
      case "pointer":
        expression = `${py ? "pointer_layer" : "pointerLayer"}(${one}, ${a}, px, py)`;
        break;
      case "material":
        expression = `${py ? "material" : "applyMaterial"}(${one}, ${a})`;
        break;
      case "blend":
        expression = py ? input.join(" + ") : `new ArrayList<Mark>(${one})`;
        break;
      case "output":
        expression = String(one);
        break;
      default:
        throw new Error("unhandled_port_operator");
    }
    spans.push({ id: node.id, kind: "node", line: lines.length + 1 + lineOffset });
    lines.push(py ? `    ${layer} = ${expression}` : `  ArrayList<Mark> ${layer} = ${expression};`);
    if (!py && node.op === "blend")
      for (const rest of input.slice(1)) lines.push(`  ${layer}.addAll(${rest});`);
    layers.set(node.id, layer);
  }
  lines.push(
    py ? `    return ${layers.get(program.output)}` : `  return ${layers.get(program.output)};\n}`,
    "",
  );
  const numericalBody = lines.slice(headerLines).join("\n");
  lines.push(py ? PYTHON_HOST.trim() : JAVA_HOST.trim(), "");
  const content = lines.join("\n");
  return {
    status: "generated" as const,
    format: py ? "py" : "pde",
    target,
    version,
    programDigest: planned.digest,
    content,
    numericalBody,
    spans,
    losses: planned.losses,
    evidence: { built: null, executed: null, verified: null },
    digest: structuredDigest("processing-desktop/v1/source", {
      target,
      version,
      content,
      graph: planned.digest,
    }),
  };
}

const PYTHON_HOST = `
origin = 0

def settings():
    py5.size(WIDTH, HEIGHT, py5.P2D)
    py5.pixel_density(1)

def setup():
    py5.frame_rate(FPS)

def draw():
    frame = max(0, py5.frame_count - 1 - origin) % FRAMES
    px = min(1.0, max(0.0, py5.mouse_x / WIDTH))
    py = min(1.0, max(0.0, py5.mouse_y / HEIGHT))
    py5.background(GROUND)
    py5.no_stroke()
    for point in evaluate(frame, px, py):
        color = PALETTE[point["ink"]]
        py5.fill((color >> 16) & 255, (color >> 8) & 255, color & 255, 255 * point["alpha"])
        py5.circle(point["x"], point["y"], 2 * point["radius"])

def key_pressed():
    global origin
    if py5.key == "r":
        origin = py5.frame_count
    if py5.key == "s":
        py5.save_frame("frame.png")

py5.run_sketch()
`;

const JAVA_HOST = `
int origin = 0;

void settings() {
  size(WIDTH, HEIGHT, P2D);
  pixelDensity(1);
}
void setup() {
  frameRate(FPS);
}
void draw() {
  int frame = Math.max(0, frameCount - 1 - origin) % FRAMES;
  double px = Math.min(1.0, Math.max(0.0, mouseX / (double)WIDTH));
  double py = Math.min(1.0, Math.max(0.0, mouseY / (double)HEIGHT));
  background(GROUND);
  noStroke();
  for (Mark point : evaluate(frame, px, py)) {
    int ink = PALETTE[point.ink];
    fill((ink >> 16) & 255, (ink >> 8) & 255, ink & 255, (float)(255 * point.alpha));
    circle((float)point.x, (float)point.y, (float)(2 * point.radius));
  }
}
void keyPressed() {
  if (key == 'r') origin = frameCount;
  if (key == 's') saveFrame("frame.png");
}
`;

export function desktopDiagnostic(
  project: Extract<ReturnType<typeof emitDesktop>, { status: "generated" }>,
  issue: {
    readonly line: number;
    readonly code:
      | "foreign_api"
      | "lifecycle"
      | "seed_in_draw"
      | "density"
      | "integer_division"
      | "renderer_precision";
  },
) {
  const hints = {
    foreign_api:
      project.target === "processing"
        ? "Use Processing Java functions inside the PDE sketch."
        : "Use the py5 module namespace in a Python sketch.",
    lifecycle: "Set size and pixel density in settings. Initialize the frame rate in setup.",
    seed_in_draw: "Keep one named stream per graph node and initialize it from the frozen seed.",
    density: "Set pixel density to one before drawing and compare logical coordinates.",
    integer_division: "Normalize frame and pointer using floating-point division.",
    renderer_precision:
      "Retain double precision during evaluation and convert only at the drawing call.",
  };
  const last = project.content.trimEnd().split("\n").length;
  if (!Number.isSafeInteger(issue.line) || issue.line < 1 || issue.line > last)
    throw new Error("invalid_source_line");
  const source = project.spans.find(({ line }) => line === issue.line) ?? null;
  return { ...issue, project: project.digest, source, hint: hints[issue.code] };
}

/** Smoke checks for the fixed source shape emitted by this adapter. Use the real host to qualify it. */
export function reviewDesktopHost(
  project: Extract<ReturnType<typeof emitDesktop>, { status: "generated" }>,
  content: string = project.content,
) {
  if (Buffer.byteLength(content) > 160_000) throw new Error("desktop_source_budget");
  const lines = content.trimEnd().split("\n");
  const py = project.target === "py5";
  const starts = py ? /^def /u : /^void /u;
  const settings = lines.findIndex((line) =>
    (py ? /^def settings\(/u : /^void settings\(/u).test(line),
  );
  const draw = lines.findIndex((line) => (py ? /^def draw\(/u : /^void draw\(/u).test(line));
  const section = (start: number) => {
    if (start < 0) return [];
    const next = lines.findIndex((line, i) => i > start && starts.test(line));
    return lines.slice(start + 1, next < 0 ? lines.length : next);
  };
  const set = section(settings);
  const drawing = section(draw);
  const size = py ? /^\s*py5\.size\(/u : /^\s*size\(/u;
  const density = py ? /^\s*py5\.pixel_density\(1\)/u : /^\s*pixelDensity\(1\)/u;
  return [
    ...(settings < 0 ||
    draw < 0 ||
    !set.some((line) => size.test(line)) ||
    drawing.some((line) => size.test(line))
      ? ["lifecycle"]
      : []),
    ...(!set.some((line) => density.test(line)) ? ["density"] : []),
    ...(drawing.some((line) => /(?:^|\W)(?:randomSeed|random_seed)\s*\(/u.test(line))
      ? ["seed_in_draw"]
      : []),
    ...(lines.some((line) => /(?:^|\W)(?:createCanvas|new\s+p5)\s*\(/u.test(line))
      ? ["foreign_api"]
      : []),
  ];
}
