import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyRingReplay, type RingObservation } from "../src/reopen.ts";
import { makeScene, sceneMaterial, type Controls } from "../src/scene.ts";

function fixture(): RingObservation {
  const basis: Controls = {
    version: 1,
    form: "ring",
    count: 8,
    spacing: 0.6,
    scale: 0.4,
    time: 0,
    material: "metal",
  };
  return {
    blender: "4.3.2",
    observations: [0.4, 0.4, 0.8, 0.4].map((scale) => ({
      carrier: "ring-node-carrier",
      sockets: { Size: "Socket_3", Count: "Socket_1", Spacing: "Socket_2" },
      controls: { Count: 8, Spacing: 0.6, Size: scale },
      vertices: makeScene({ ...basis, scale }).objects.flatMap(({ position, vertices }) =>
        vertices.map(([x, y, z]) => [x + position[0], y + position[1], z + position[2]]),
      ),
      triangles: 96,
      units: "METRIC",
      unitScale: 1,
      materials: [
        {
          ...sceneMaterial("metal"),
          rgba: [...sceneMaterial("metal").rgba],
          role: "fixture-metal",
        },
      ],
    })),
  };
}

test("reopen comparator detects stale or damaged Geometry Nodes results", () => {
  const receipt = fixture();
  assert.equal(verifyRingReplay(receipt).status, "matched");
  const revised = receipt.observations[2];
  const restored = receipt.observations[3];
  assert.ok(revised && restored);
  revised.sockets["Size"] = "Socket_5";
  revised.materials = [];
  revised.triangles--;
  restored.vertices.pop();
  assert.deepEqual(verifyRingReplay(receipt).failures, [
    "modifier_socket_identity",
    "topology",
    "material_assignment",
    "world_geometry",
  ]);
});
