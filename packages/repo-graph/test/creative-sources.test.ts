import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { admit, extract, graphDigest, GraphStore, link, type Snapshot } from "../src/index.ts";

const PY = [
  '"""def pretend(): pass"""',
  "from .helper import scale as level",
  "from . import unresolved",
  "import math as m",
  "class Sketch:",
  "    @staticmethod",
  "    def render():",
  "        def shade():",
  "            return 1",
  "        return shade()",
  "async def capture():",
  '    return __import__("runtime-name")',
  "if False:",
  "    def conditional(): pass",
].join("\n");
const RS = [
  "mod samples;",
  "// fn fake() {}",
  "struct Brush;",
  "impl Brush {",
  '    fn replay() { let s = r#"fn pretend() {}"#; }',
  "}",
  "pub fn tick() {}",
  "trait Painter { fn sample(); }",
  "mod never_found;",
  "#[cfg(unix)]",
  "fn optional() {}",
  "macro_rules! outline { () => { fn pretend() {} }; }",
].join("\n");
const WGSL = [
  "// @group(0) @binding(9) var stray: texture_2d<f32>;",
  "@group(0) @binding(2)",
  "var<uniform> camera: Camera;",
  "@group(1) @binding(0) var paint: texture_2d<f32>;",
  "struct Input { @location(1) xy: vec2<f32>, }",
  "@vertex fn vertex_main(in: Input) -> @builtin(position) vec4<f32> { return vec4<f32>(in.xy, 0.0, 1.0); }",
  "@fragment fn fragment_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
  "@compute @workgroup_size(8) fn update() {}",
].join("\n");
const GLSL = [
  "#version 300 es",
  "/* uniform float pretend; */",
  "layout(location=0) in vec3 axis;",
  "uniform float time;",
  "uniform vec3 tint;",
  "out vec4 colour;",
  "void main() { colour = vec4(tint, time); }",
  '#include "missing.glsl"',
  "#if FEATURE",
  "#endif",
].join("\n");

test("Python AST extracts qualified definitions, aliases and exact CRLF-normalized spans", () => {
  const values = extract("art/scene.py", PY);
  const defs = values
    .filter(({ kind }) => kind === "symbol")
    .map(({ name, start }) => [name, start]);
  assert.deepEqual(defs, [
    ["Sketch", 5],
    ["Sketch.render", 7],
    ["Sketch.render.shade", 8],
    ["capture", 11],
    ["conditional", 14],
  ]);
  assert.ok(
    values.some(
      (f) =>
        f.kind === "import" &&
        f.data["level"] === 1 &&
        Array.isArray(f.data["aliases"]) &&
        f.data["aliases"].includes("level"),
    ),
  );
  assert.ok(values.some((f) => f.kind === "native_unresolved" && f.name === "dynamic-import"));
  assert.equal(values.find(({ name }) => name === "conditional")?.data["conditional"], true);
  assert.ok(!values.some(({ name }) => name === "pretend"));
  for (const broken of [
    "def a(:",
    " def bad(): pass",
    "class {",
    "import .x",
    "def unfinished():\nif",
  ]) {
    assert.equal(extract("x.py", broken)[0]?.kind, "parse_error");
  }
  assert.equal(admit("bench/algorithms/reference/make_vectors.py", 512).admitted, true);
});

test("Rust retains unresolved scope syntax and binds only a unique explicit local module", () => {
  const values = extract("src/lib.rs", RS);
  const symbols = values.filter(({ kind }) => kind === "symbol");
  for (const [name, line] of [
    ["samples", 1],
    ["Brush", 3],
    ["Brush::replay", 5],
    ["tick", 7],
    ["Painter", 8],
  ] as const) {
    assert.ok(
      symbols.some((f) => f.name === name && f.start === line),
      name,
    );
  }
  assert.ok(!symbols.some(({ name }) => name.includes("pretend") || name.includes("fake")));
  assert.ok(values.some(({ name, kind }) => name === "outline" && kind === "native_unresolved"));
  assert.ok(values.some((f) => f.name === "optional" && f.data["conditional"] === true));
  assert.equal(extract("broken.rs", "fn damaged() {")[0]?.kind, "parse_error");
  const files = [
    { path: "src/lib.rs", blob: "a".repeat(40), source: RS, facts: values },
    { path: "src/samples.rs", blob: "b".repeat(40), source: "", facts: [] },
  ];
  const left = link("left", files);
  const right = link("right", files.slice(0, 1));
  assert.ok(left.edges.some((e) => e.resolution === "resolved" && e.to.includes("src/samples.rs")));
  assert.ok(left.edges.some((e) => e.resolution === "unresolved" && e.to.includes("never_found")));
  assert.ok(right.edges.every((edge) => !edge.to.startsWith("left:")));
});

test("Rust claims only bounded unconditional literal values", () => {
  const source = [
    "const LIMIT: u64 = 65_536;",
    "pub const SHIFT: i8 = -128;",
    "const ENABLED: bool = true;",
    "const OUT_OF_RANGE: u8 = 256;",
    "const EXPR: u64 = LIMIT + 1;",
    "#[cfg(unix)]",
    "const CONDITIONAL: u64 = 7;",
    'const LABEL: &str = "const FAKE: u16 = 1;";',
    "const COMPUTED: u8 = { const INNER: u8 = 4; INNER };",
  ].join("\n");
  const values = extract("fixture.rs", source)
    .filter(({ kind }) => kind === "constant_value")
    .map(({ name, start, data }) => [name, start, data["value"]]);
  assert.deepEqual(values, [
    ["LIMIT", 1, 65536],
    ["SHIFT", 2, -128],
    ["ENABLED", 3, true],
    ["OUT_OF_RANGE", 4, null],
    ["EXPR", 5, null],
    ["CONDITIONAL", 6, null],
    ["LABEL", 8, null],
    ["COMPUTED", 9, null],
  ]);
});

test("shader fixtures identify stages, resources, locations and unsupported preprocessing", () => {
  const wgsl = extract("art/study.wgsl", WGSL);
  for (const name of ["camera", "paint", "xy", "vertex_main", "fragment_main", "update"])
    assert.ok(
      wgsl.some((f) => f.name === name),
      name,
    );
  assert.equal(wgsl.find(({ name }) => name === "camera")?.start, 2);
  assert.equal(wgsl.find(({ name }) => name === "camera")?.data["binding"], "2");
  assert.equal(wgsl.find(({ name }) => name === "vertex_main")?.data["stage"], "vertex");
  const glsl = extract("art/study.vert", GLSL);
  for (const name of ["axis", "time", "tint", "colour", "main"])
    assert.ok(
      glsl.some((f) => f.name === name),
      name,
    );
  assert.equal(glsl.find(({ name }) => name === "axis")?.start, 3);
  assert.equal(glsl.find(({ name }) => name === "main")?.data["stage"], "vertex");
  assert.ok(glsl.some((f) => f.kind === "native_unresolved" && f.name === "include"));
  assert.ok(![...glsl, ...wgsl].some((f) => ["pretend", "stray"].includes(f.name)));
  for (const file of ["bad.glsl", "bad.wgsl", "bad.frag", "bad.vert"]) {
    assert.equal(extract(file, "/* unclosed")[0]?.kind, "parse_error");
  }
  assert.equal(admit("assets/render.spv", 64).admitted, false);
});

test("static embedded shader facts cite host source and dynamic interpolation stays unresolved", () => {
  const host = [
    "const brush = wgsl`",
    "@group(0) @binding(4) var<uniform> colour: vec4<f32>;",
    "`;",
    "const fragmentShader = `",
    "uniform vec4 colour;",
    "void main() {}",
    "`;",
    "const generated = glsl`uniform float ${extension};`;",
  ].join("\n");
  const flat = extract("host.ts", host);
  assert.equal(
    flat.find((f) => f.kind === "shader_interface" && f.data["hostBinding"] === "brush")?.start,
    2,
  );
  assert.equal(
    flat.find((f) => f.kind === "shader_interface" && f.data["hostBinding"] === "fragmentShader")
      ?.start,
    5,
  );
  assert.ok(flat.some((f) => f.kind === "native_unresolved" && f.name === "generated"));
});

function snap(revision: string, rows: [string, string][]): Snapshot {
  const blobs = rows.map(([path, source]) => ({
    path,
    source,
    blob: createHash("sha1")
      .update(`blob ${Buffer.byteLength(source)}\0`)
      .update(source)
      .digest("hex"),
  }));
  return {
    revision,
    committedAt: "2026-03-01T00:00:00.000Z",
    entries: blobs.map(({ path, blob, source }) => ({
      path,
      blob,
      size: Buffer.byteLength(source),
    })),
    read: (ids) =>
      new Map(
        blobs
          .filter(({ blob }) => ids.includes(blob))
          .map(({ blob, source }) => [blob, Buffer.from(source)]),
      ),
  };
}

test("cache reuse, rename and newer symbol spans match a cold build", (t) => {
  const old = snap("a".repeat(40), [
    ["art/sketch.py", PY],
    ["art/helper.py", "def scale(): pass"],
    ["piece.wgsl", WGSL],
  ]);
  const next = snap("b".repeat(40), [
    ["art/sketch.py", PY],
    ["other/helper.py", "def scale(): pass"],
    ["piece.wgsl", WGSL],
  ]);
  const warmed = new GraphStore(":memory:");
  const cold = new GraphStore(":memory:");
  t.after(() => {
    warmed.close();
    cold.close();
  });
  warmed.index("model", old);
  assert.equal(warmed.index("model", next).reused, 2);
  cold.index("model", next);
  assert.equal(
    graphDigest(warmed.graph("model", next.revision)),
    graphDigest(cold.graph("model", next.revision)),
  );
  assert.ok(
    warmed
      .graph("model", old.revision)
      .edges.some((edge) => edge.resolution === "resolved" && edge.to.includes("art/helper.py")),
  );
  assert.ok(
    !warmed
      .graph("model", next.revision)
      .edges.some((edge) => edge.resolution === "resolved" && edge.to.includes("art/helper.py")),
  );
  for (const rejected of [
    "deps/vendor/code.py",
    ".venv/art.py",
    "native/target/out.rs",
    "cache/__pycache__/last.py",
    "art/piece.spv",
    "raw/.env.py",
  ]) {
    assert.equal(admit(rejected, 512).admitted, false);
  }
});

test("a snapshot cannot change selection under one SHA or publish forged bytes", (t) => {
  const store = new GraphStore(":memory:");
  t.after(() => store.close());
  const first = snap("f".repeat(40), [["lib.py", "LIMIT = 16\n"]]);
  store.index("model", first);
  const expanded = snap(first.revision, [
    ["lib.py", "LIMIT = 16\n"],
    ["branch.rs", "fn fold() {}\n"],
  ]);
  assert.throws(() => store.index("model", expanded), /revision_selection_changed/u);
  const wrong = {
    ...first,
    revision: "d".repeat(40),
    read: () => new Map(first.entries.map(({ blob }) => [blob, Buffer.from("LIMIT = 64\n")])),
  };
  assert.throws(() => store.index("model", wrong), /snapshot_blob_integrity/u);
  assert.equal(store.report("model", wrong.revision), null);
  assert.equal(store.file("model", first.revision, "lib.py")?.source, "LIMIT = 16\n");
});

test("qualified native members retain conditional declarations and Python constants require one write", () => {
  const rust = extract(
    "conditional.rs",
    '#[allow(dead_code)]\n#[cfg(feature = "native")]\nmod engine {\n  fn render() {}\n}\nfn ordinary() {}',
  );
  assert.equal(
    rust.find((fact) => fact.name === "engine::render" && fact.kind === "symbol")?.data[
      "conditional"
    ],
    true,
  );
  assert.equal(rust.find((fact) => fact.name === "ordinary")?.data["conditional"], false);
  const glsl = extract(
    "choice.glsl",
    "#if EXTENSION\nuniform int sampleCount;\n#endif\nuniform int scale;",
  );
  assert.equal(glsl.find((fact) => fact.name === "sampleCount")?.data["conditional"], true);
  assert.equal(glsl.find((fact) => fact.name === "scale")?.data["conditional"], false);
  const py = extract(
    "settings.py",
    "LIMIT: int = 18\nCHANGING = 12\nif enabled:\n    CHANGING = 24\nDYNAMIC = compute()\n",
  );
  assert.deepEqual(
    py.filter((f) => f.kind === "constant_value").map((f) => [f.name, f.start, f.data["value"]]),
    [["LIMIT", 1, 18]],
  );
});
