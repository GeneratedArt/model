import assert from "node:assert/strict";
import { test } from "node:test";
import { actuatorSection } from "../src/section-driver.ts";

test("synthetic pressure selects genuine 4D sections independently of the view", () => {
  const center = actuatorSection(0.5);
  const displaced = actuatorSection(0.85);
  assert.equal(center.offset, 0);
  assert.ok(center.section.vertices.length >= 8);
  assert.ok(displaced.section.vertices.length >= 8);
  assert.notDeepEqual(displaced.section.vertices, center.section.vertices);
  assert.deepEqual(actuatorSection(0.85), displaced);
  assert.throws(() => actuatorSection(-0.1), /section_control_range/);
});
