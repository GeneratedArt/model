import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { inspectProgram, programDigest } from "../../../packages/visual-program/src/program.ts";
import {
  changedBounds,
  finiteGeometry,
  frameGeometry,
  rasterReference,
} from "../../../packages/visual-program/src/reference.ts";
import { STUDIES, studyProgram } from "../src/studies.ts";
import { describeStudy } from "../src/lesson.ts";

for (const study of STUDIES) {
  test(`${study.id} teaches a checked invariant and exposes a fault`, () => {
    const lesson = describeStudy(study);
    assert.equal(lesson.neutral.status, "observed");
    assert.ok(Object.values(lesson.neutral.checks).every(Boolean), study.id);
    assert.ok(lesson.neutral.motionMatches);
    assert.ok(
      lesson.controls.every(
        ({ affected, preview }) =>
          affected.includes("output") &&
          preview.undoRestored &&
          /^sha256:[a-f0-9]{64}$/u.test(preview.rgbaDigest),
      ),
    );
    const fault = lesson.deliberateFault;
    assert.ok(
      fault.status === "refused" ||
        !fault.motionMatches ||
        Object.values(fault.checks).some((passed) => !passed),
      study.id,
    );
  });
  test(`${study.id} renders and responds to every declared knob`, () => {
    const program = studyProgram(study);
    assert.ok(study.trace && study.fault);
    const digest = programDigest(program);
    const pointer = { x: 0.77, y: 0.27 };
    const neutral = rasterReference(program, 15, pointer);
    assert.ok(neutral.marks.length > 0 && finiteGeometry(neutral.marks));
    assert.deepEqual(rasterReference(program, 15, pointer).rgba, neutral.rgba);
    if (["rain-currents", "cellular-garden", "paper-echo"].includes(study.id)) {
      assert.notDeepEqual(rasterReference(program, 0, pointer).rgba, neutral.rgba);
    }
    for (const control of program.controls) {
      const extremes = [control.minimum, control.maximum].map((to) =>
        applyEdit(program, {
          base: digest,
          changes: [{ control: control.name, from: control.value, to }],
        }),
      );
      assert.ok(
        extremes.some(({ program: changed }) =>
          changedBounds(
            neutral.rgba,
            rasterReference(changed, 15, pointer).rgba,
            program.width,
            program.height,
          ),
        ),
        `control ${control.name} did not affect the rendered study`,
      );
    }
    const broken = { ...program, controls: program.controls.slice(1) };
    assert.throws(() => inspectProgram(broken), /incompatible_control_unit/u);
  });
}

test("packing points satisfy their actual geometric separation and anchored seeds are independent", () => {
  const packed = studyProgram(STUDIES.find(({ id }) => id === "packed-lanterns")!);
  const marks = frameGeometry(packed, 0).marks;
  assert.ok(marks.length > 8);
  for (const [index, a] of marks.entries())
    for (const b of marks.slice(index + 1)) {
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.radius + b.radius + 2 - 1e-8);
    }
  const scatter = studyProgram(STUDIES.find(({ id }) => id === "seeded-islands")!);
  assert.notDeepEqual(
    frameGeometry(scatter, 0).marks,
    frameGeometry({ ...scatter, seed: 18 }, 0).marks,
  );
});
