import { encodePng } from "../../../bench/browser/src/png.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { programDigest } from "../../../packages/visual-program/src/program.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { STUDIES, studyProgram } from "./studies.ts";

const tile = 96;
const gap = 4;
const columns = 7;
const width = (tile + gap) * columns + gap;
const height = (tile + gap) * STUDIES.length + gap;
const rgba = new Uint8Array(width * height * 4);
for (let offset = 0; offset < rgba.length; offset += 4) rgba.set([27, 38, 51, 255], offset);
for (const [row, study] of STUDIES.entries()) {
  const original = studyProgram(study);
  const base = programDigest(original);
  const variants = [
    original,
    ...original.controls.flatMap((control) =>
      [control.minimum, control.maximum].map(
        (to) =>
          applyEdit(original, {
            base,
            changes: [{ control: control.name, from: control.value, to }],
          }).program,
      ),
    ),
  ];
  for (const [column, program] of variants.entries()) {
    const rendered = rasterReference(program, 15, { x: 0.77, y: 0.27 });
    for (let y = 0; y < tile; y++) {
      const start = ((gap + row * (tile + gap) + y) * width + gap + column * (tile + gap)) * 4;
      rgba.set(rendered.rgba.subarray(y * tile * 4, (y + 1) * tile * 4), start);
    }
  }
}
process.stdout.write(encodePng({ width, height, rgba }));
