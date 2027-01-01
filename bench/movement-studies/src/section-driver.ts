import { rotated, section, tesseract } from "../../four-space/src/space.ts";

/** One normalized synthetic actuator value selects a section. No camera state enters the cut. */
export function actuatorSection(control: number) {
  if (!Number.isFinite(control) || control < 0 || control > 1)
    throw new Error("section_control_range");
  const form = rotated(tesseract(), [{ plane: "zw", radians: Math.PI / 5 }]);
  const offset = (control - 0.5) * 1.24;
  return { offset, section: section(form, [0, 0, 0, 1], offset) };
}
