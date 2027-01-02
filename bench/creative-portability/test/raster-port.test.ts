import assert from "node:assert/strict";
import { test } from "node:test";
import { frameGeometry, rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { compareBrowserRaster } from "../src/raster-port.ts";
import { PORT_FIXTURES, REPLAY } from "./fixtures.ts";

test("rejects a blank or displaced browser frame with the expected viewport", () => {
  const graph = PORT_FIXTURES["rain-currents"];
  const sample = REPLAY[0];
  assert.ok(sample);
  const { frame, pointer } = sample;
  const reference = rasterReference(graph, frame, pointer);
  const { marks } = frameGeometry(graph, frame, pointer);
  const expected = compareBrowserRaster(reference, reference.rgba, graph.background, marks);
  assert.equal(expected.matched, true);
  assert.ok(expected.foreground > 0);
  const color = parseInt(graph.background.slice(1), 16);
  const blank = Uint8Array.from(
    reference.rgba,
    (_, index) => [color >>> 16, (color >>> 8) & 255, color & 255, 255][index % 4] ?? 0,
  );
  assert.equal(compareBrowserRaster(reference, blank, graph.background, marks).matched, false);
  const displaced = rasterReference(graph, 17, pointer);
  assert.equal(
    compareBrowserRaster(reference, displaced.rgba, graph.background, marks).matched,
    false,
  );
});
