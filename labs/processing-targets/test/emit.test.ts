import assert from "node:assert/strict";
import { test } from "node:test";
import { frameGeometry } from "../../../packages/visual-program/src/reference.ts";
import { PORT_FIXTURES, REPLAY } from "../../../bench/creative-portability/test/fixtures.ts";
import { DESKTOP_VERSION, desktopDiagnostic, emitDesktop, reviewDesktopHost } from "../src/emit.ts";

for (const name of ["curve-endpoints", "rain-currents", "gesture-thread"] as const) {
  test("Processing and py5 source for " + name, () => {
    const input = PORT_FIXTURES[name];
    const java = emitDesktop(input, "processing", DESKTOP_VERSION.processing);
    const python = emitDesktop(input, "py5", DESKTOP_VERSION.py5);
    assert.ok(java.status === "generated" && python.status === "generated");
    assert.equal(java.programDigest, python.programDigest);
    assert.notEqual(java.digest, python.digest);
    assert.match(java.content, /void settings\(\)[\s\S]*pixelDensity\(1\)/u);
    assert.match(python.content, /def settings\(\):[\s\S]*py5\.pixel_density\(1\)/u);
    assert.match(java.content, /frameCount - 1 - origin/u);
    assert.match(python.content, /frame_count - 1 - origin/u);
    assert.match(java.content, /saveFrame\("frame.png"\)/u);
    assert.match(python.content, /py5.save_frame\("frame.png"\)/u);
    for (const project of [java, python]) {
      assert.deepEqual(reviewDesktopHost(project), []);
      assert.deepEqual(project.evidence, { built: null, executed: null, verified: null });
      const lines = project.content.split("\n");
      for (const span of project.spans) {
        assert.match(
          lines[span.line - 1] ?? "",
          span.kind === "node" ? /layer_\d+ =/u : /control_/u,
        );
      }
    }
  });
}

test("source diagnostics resolve a generated line and explain host mistakes", () => {
  const project = emitDesktop(PORT_FIXTURES["rain-currents"], "py5", DESKTOP_VERSION.py5);
  assert.equal(
    emitDesktop(PORT_FIXTURES["rain-currents"], "py5", "legacy-python-mode").status,
    "blocked",
  );
  assert.ok(project.status === "generated");
  const line = project.spans.find(({ kind }) => kind === "node")?.line;
  assert.ok(line);
  for (const code of [
    "foreign_api",
    "lifecycle",
    "seed_in_draw",
    "density",
    "integer_division",
  ] as const) {
    const diagnostic = desktopDiagnostic(project, { line, code });
    assert.equal(diagnostic.source?.id, "layer-0");
    assert.ok(diagnostic.hint.length > 10);
  }
  assert.throws(
    () => desktopDiagnostic(project, { line: 0, code: "density" }),
    /invalid_source_line/u,
  );
});

test("desktop lifecycle review identifies incorrect APIs, settings and seed or density drift", () => {
  const fixture = PORT_FIXTURES["rain-currents"];
  const java = emitDesktop(fixture, "processing", DESKTOP_VERSION.processing);
  const python = emitDesktop(fixture, "py5", DESKTOP_VERSION.py5);
  assert.ok(java.status === "generated" && python.status === "generated");
  assert.deepEqual(
    reviewDesktopHost(java, java.content.replace("size(WIDTH", "createCanvas(WIDTH")),
    ["lifecycle", "foreign_api"],
  );
  const edited = python.content
    .replace("py5.pixel_density(1)", "py5.pixel_density(2)")
    .replace("def draw():", "def draw():\n    py5.size(WIDTH, HEIGHT)\n    py5.random_seed(2)");
  assert.deepEqual(reviewDesktopHost(python, edited), ["lifecycle", "density", "seed_in_draw"]);
});

test("replaying one pointer control preserves the input wave", () => {
  const graph = PORT_FIXTURES["gesture-thread"];
  const pointer = REPLAY[1]?.pointer;
  assert.ok(pointer);
  const changed = {
    ...graph,
    controls: graph.controls.map((control) =>
      control.name === "gain" ? { ...control, value: 0.8 } : control,
    ),
  };
  const before = frameGeometry(graph, 17, pointer);
  const after = frameGeometry(changed, 17, pointer);
  assert.deepEqual(before.layers.get("layer-0"), after.layers.get("layer-0"));
  assert.notDeepEqual(before.marks, after.marks);
});
