import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { sha256 } from "../../contracts/src/index.ts";
import { test } from "node:test";
import { STUDIES, studyProgram } from "../../../labs/creative-coding/src/studies.ts";
import { applyEdit } from "../../visual-program/src/edit.ts";
import { parseProgram, programDigest, serializeProgram } from "../../visual-program/src/program.ts";
import { compileProject, reconcileSource, TARGETS } from "../src/compiler.ts";

for (const target of ["canvas", "p5", "svg", "three"] as const) {
  for (const id of ["ink-grammar", "rain-currents"]) {
    test(`${target} emits an inspectable ${id} project with deterministic source`, () => {
      const fixture = studyProgram(STUDIES.find((study) => study.id === id)!);
      const profile = { target, revision: TARGETS[target], frame: 11 };
      const project = compileProject(fixture, profile);
      assert.equal(project.status, "compiled");
      assert.deepEqual(project, compileProject(fixture, profile));
      assert.deepEqual(project, compileProject(parseProgram(serializeProgram(fixture)), profile));
      assert.equal(project.graph, programDigest(fixture));
      assert.ok(project.files[project.entrypoint]);
      assert.equal(
        project.dependency,
        ["p5", "three"].includes(target) ? "missing_offline_library" : "complete",
      );
      assert.ok(
        project.spans.every(({ file, line, id: name }) =>
          project.files[file]?.split("\n")[line - 1]?.includes(name),
        ),
      );
      for (const [file, text] of Object.entries(project.files)) {
        if (!file.endsWith(".mjs")) continue;
        const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], {
          input: text,
          encoding: "utf8",
        });
        assert.equal(syntax.status, 0, syntax.stderr);
      }
      if (target === "svg") {
        assert.match(project.files[project.entrypoint] ?? "", /<circle /u);
        assert.doesNotMatch(project.files[project.entrypoint] ?? "", /<script/u);
      }
    });
  }
}

test("refuses static loss without an explicit frame, wrong target API and unreviewed library bytes", () => {
  const program = studyProgram(STUDIES.find((study) => study.id === "rain-currents")!);
  assert.deepEqual(compileProject(program, { target: "svg", revision: TARGETS.svg }), {
    status: "blocked",
    reason: "choose_static_svg_frame",
    target: "svg",
  });
  assert.deepEqual(compileProject(program, { target: "p5", revision: "processing-4" }), {
    status: "blocked",
    reason: "unsupported_target_profile",
    target: "p5",
  });
  assert.deepEqual(
    compileProject(program, {
      target: "p5",
      revision: TARGETS.p5,
      library: { digest: "wrong", source: "fixture" },
    }),
    {
      status: "blocked",
      reason: "dependency_digest_mismatch",
      target: "p5",
    },
  );
});

test("recompile preserves disjoint hand edits and refuses overlaps", () => {
  const program = studyProgram(STUDIES[0]!);
  const profile = { target: "canvas", revision: TARGETS.canvas } as const;
  const before = compileProject(program, profile);
  assert.equal(before.status, "compiled");
  const changed = applyEdit(program, {
    base: before.graph,
    changes: [{ control: "spacing", from: 14, to: 17 }],
  });
  const after = compileProject(changed.program, profile);
  assert.equal(after.status, "compiled");
  const original = before.files["program.mjs"]!;
  const local = {
    ...before.files,
    "program.mjs": original.replace("Editable v1", "Artist annotated v1"),
    "player.mjs": before.files["player.mjs"]! + "\n// Hand-written artist note\n",
  };
  const merged = reconcileSource(before, local, after);
  assert.equal(merged.status, "merged");
  assert.match(merged.files["program.mjs"]!, /Artist annotated/u);
  assert.match(merged.files["program.mjs"]!, /"value":17/u);
  assert.match(merged.files["player.mjs"]!, /Hand-written artist note/u);
  const conflict = reconcileSource(
    before,
    { ...local, "program.mjs": original.replace('"value":14', '"value":19') },
    after,
  );
  assert.deepEqual(conflict, { status: "conflict", conflicts: ["program.mjs"] });
  const inserted = reconcileSource(
    before,
    { ...before.files, "program.mjs": `// More context from the artist\n${original}` },
    after,
  );
  assert.equal(inserted.status, "merged");
  assert.match(inserted.files["program.mjs"]!, /^\/\/ More context from the artist\n/u);
  assert.match(inserted.files["program.mjs"]!, /"value":17/u);
  const changedLine = original.split("\n").find((line) => line.includes('"value":14'));
  assert.ok(changedLine);
  const ambiguous = reconcileSource(
    before,
    {
      ...before.files,
      "program.mjs": original.replace(changedLine, `${changedLine}\n${changedLine}`),
    },
    after,
  );
  assert.deepEqual(ambiguous, { status: "conflict", conflicts: ["program.mjs"] });
});

test("the dependency digest alone does not grant offline library approval", () => {
  const program = studyProgram(STUDIES[0]!);
  const local = "/* original synthetic vendor fixture */";
  const digest = sha256(local);
  const target = {
    target: "three",
    revision: TARGETS.three,
    library: { digest, source: local },
  } as const;
  assert.deepEqual(compileProject(program, target), {
    status: "blocked",
    reason: "dependency_not_reviewed",
    target: "three",
  });
  const granted = compileProject(
    program,
    target,
    (name, version, received) =>
      name === "three" && version === TARGETS.three && received === digest,
  );
  assert.equal(granted.status, "compiled");
  assert.equal(granted.files["vendor/three.mjs"], local);
});

test("a review callback cannot replace the admitted source bytes during compilation", () => {
  const base = studyProgram(STUDIES[0]!);
  const palette = [...base.palette];
  const library = { source: "/* Reviewed local test marker. */", digest: "" };
  library.digest = sha256(library.source);
  const { source } = library;
  const project = compileProject(
    { ...base, palette },
    { target: "three", revision: TARGETS.three, library },
    () => {
      palette[0] = "#000000";
      library.source = "/* Unreviewed replacement marker. */";
      return true;
    },
  );
  assert.equal(project.status, "compiled");
  assert.equal(project.graph, programDigest(base));
  assert.equal(project.files["vendor/three.mjs"], source);
});
