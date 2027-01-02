import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { emitScene, makeScene, reviseScene, sceneMaterial, type Controls } from "./scene.ts";

const initial: Controls = {
  version: 1,
  form: "ring",
  count: 8,
  spacing: 0.6,
  scale: 0.4,
  time: 0,
  material: "metal",
};
const tolerance = 0.00001;
const near = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) <= tolerance;
const vector = (expected: readonly number[], actual: readonly number[]) =>
  expected.length === actual.length && expected.every((value, axis) => near(actual[axis], value));

type Material = { role: string; rgba: number[]; metallic: number; roughness: number };
type Observation = {
  carrier: string;
  sockets: Record<string, string>;
  controls: Record<string, number>;
  vertices: number[][];
  triangles: number;
  units: string;
  unitScale: number;
  materials: Material[];
};
export interface RingObservation {
  blender: string;
  observations: Observation[];
}

/** Compare a local Blender probe's readback to the independent TypeScript scene. */
export function verifyRingReplay(receipt: RingObservation) {
  const failures = new Set<string>();
  const original = makeScene(initial);
  const revised = reviseScene(initial, { base: original.digest, field: "scale", value: 0.8 });
  const restored = reviseScene(revised.scene.controls, revised.inverse).scene;
  const scenes = [original, original, revised.scene, restored];
  if (!/^4\.3\.\d+$/u.test(receipt.blender) || receipt.observations.length !== scenes.length)
    failures.add("incomplete_host_evidence");
  const sockets = receipt.observations[0]?.sockets;
  for (const [index, scene] of scenes.entries()) {
    const observation = receipt.observations[index];
    if (!observation) continue;
    if (observation.carrier !== "ring-node-carrier") failures.add("carrier_identity");
    if (observation.units !== "METRIC" || !near(observation.unitScale, 1)) failures.add("units");
    const socketNames = ["Count", "Spacing", "Size"];
    const observedSockets = socketNames.map((name) => observation.sockets[name]);
    if (
      Object.keys(observation.sockets).length !== 3 ||
      new Set(observedSockets).size !== 3 ||
      observedSockets.some(
        (socket, slot) => !socket || socket !== sockets?.[socketNames[slot] ?? ""],
      )
    )
      failures.add("modifier_socket_identity");
    if (
      !near(observation.controls["Count"], scene.controls.count) ||
      !near(observation.controls["Spacing"], scene.controls.spacing) ||
      !near(observation.controls["Size"], scene.controls.scale)
    )
      failures.add("control_values");
    const expectedVertices = scene.objects.flatMap(({ vertices, position }) =>
      vertices.map(([x, y, z]) => [x + position[0], y + position[1], z + position[2]]),
    );
    const used = new Set<number>();
    for (const expected of expectedVertices) {
      const match = observation.vertices.findIndex(
        (actual, i) => !used.has(i) && vector(expected, actual),
      );
      if (match >= 0) used.add(match);
    }
    if (used.size !== expectedVertices.length || used.size !== observation.vertices.length)
      failures.add("world_geometry");
    const triangleCount = scene.objects
      .flatMap(({ faces }) => faces)
      .reduce((sum, face) => sum + face.length - 2, 0);
    if (observation.triangles !== triangleCount) failures.add("topology");
    const expected = sceneMaterial(scene.controls.material);
    const [paint] = observation.materials;
    if (
      observation.materials.length !== 1 ||
      paint?.role !== "fixture-metal" ||
      !vector(expected.rgba, paint.rgba) ||
      !near(paint.metallic, expected.metallic) ||
      !near(paint.roughness, expected.roughness)
    )
      failures.add("material_assignment");
  }
  const source = emitScene(initial, "geometry-nodes", "4.3");
  if (source.status === "blocked") throw new Error("ring_fixture_unavailable");
  return {
    version: 1,
    evidenceClass: "synthetic",
    status: failures.size ? "drift" : "matched",
    blender: receipt.blender,
    failures: [...failures],
    toleranceMetres: tolerance,
    source: source.digest,
    probe: sha256(readFileSync(new URL("./blender_reopen_probe.py", import.meta.url))),
    expectedBounds: scenes.map(({ expectedBounds }) => expectedBounds),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [workspace, ...extra] = process.argv.slice(2);
  if (!workspace || extra.length) throw new Error("expected_reopen_workspace");
  const artifact = join(workspace, "observations.json");
  if (statSync(artifact).size > 100_000) throw new Error("oversized_ring_observation");
  const result = verifyRingReplay(JSON.parse(readFileSync(artifact, "utf8")) as RingObservation);
  const projects = Object.fromEntries(
    ["original.blend", "revised.blend", "restored.blend"].map((file) => {
      const path = join(workspace, file);
      const bytes = statSync(path).size;
      if (bytes < 1 || bytes > 32_000_000) throw new Error("invalid_blend_project_size");
      return [file, { bytes, digest: sha256(readFileSync(path)) }];
    }),
  );
  console.log(JSON.stringify({ ...result, projects }, null, 2));
  if (result.status !== "matched") process.exitCode = 1;
}
