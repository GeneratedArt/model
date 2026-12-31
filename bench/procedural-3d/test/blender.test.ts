import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeGlb } from "../src/gltf.ts";
import { box, lathe, matte, surface, sweep, type Instance } from "../src/mesh.ts";
import { add, bounds3 } from "../src/vector.ts";

const script = `import json, sys
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=sys.argv[-1])
bpy.context.view_layer.update()
objects = []
for obj in bpy.context.scene.objects:
    if obj.type != "MESH":
        continue
    points = [obj.matrix_world @ vertex.co for vertex in obj.data.vertices]
    y_up = [(v.x, v.z, -v.y) for v in points]
    material = obj.data.materials[0]
    paint = next(node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
    objects.append({
        "name": obj.name, "id": obj.get("semanticId"), "triangles":len(obj.data.polygons),
        "lo": [min(p[axis] for p in y_up) for axis in range(3)],
        "hi": [max(p[axis] for p in y_up) for axis in range(3)],
        "base": list(paint.inputs["Base Color"].default_value),
    })
print("GART_IMPORT="+json.dumps(objects))`;

test(
  "Blender independently imports original GLB meshes without autoload",
  {
    skip:
      process.env["GART_RUN_SPATIAL_BLENDER"] === "1"
        ? false
        : "opt-in local Blender fixture profile unavailable",
  },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gart-blender-spatial-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const parts: readonly Instance[] = [
      { id: "box", mesh: box([0.6, 1.1, 0.4]), material: matte, offset: [0, 0.7, -0.5] },
      {
        id: "arch",
        mesh: sweep(
          [
            [-1, -1],
            [0.2, 0.4],
            [1.2, -1],
          ],
          0.12,
          12,
        ),
        material: matte,
        offset: [0.5, 2, 1.2],
      },
      {
        id: "vessel",
        mesh: lathe(
          [
            [0.5, -1],
            [0.8, 0],
            [0.4, 1],
          ],
          24,
        ),
        material: matte,
        offset: [2, 1, -1],
      },
      { id: "terrain", mesh: surface(2, 0.2, 24, 7), material: matte, offset: [-2, 0.1, 0] },
    ];
    const file = join(dir, "original.glb");
    writeFileSync(file, encodeGlb(parts, true).bytes);
    const processor = spawnSync(
      "blender",
      [
        "-b",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "5",
        "--python-expr",
        script,
        "--",
        file,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 512 * 1024,
      },
    );
    assert.equal(processor.status, 0, processor.stderr);
    const line = processor.stdout.split("\n").find((value) => value.startsWith("GART_IMPORT="));
    assert.ok(line, processor.stdout);
    const observed = JSON.parse(line.slice("GART_IMPORT=".length)) as {
      id: string;
      name: string;
      triangles: number;
      lo: number[];
      hi: number[];
      base: number[];
    }[];
    assert.deepEqual(observed.map(({ id }) => id).sort(), parts.map(({ id }) => id).sort());
    for (const part of parts) {
      const row = observed.find(({ id }) => id === part.id);
      assert.ok(row);
      const expected = bounds3(part.mesh.positions.map((p) => add(p, part.offset)));
      assert.equal(row.name, part.id);
      assert.equal(row.triangles, part.mesh.indices.length / 3);
      for (const axis of [0, 1, 2] as const) {
        assert.ok(Math.abs((row.lo[axis] ?? Infinity) - expected.lo[axis]) < 1e-5);
        assert.ok(Math.abs((row.hi[axis] ?? Infinity) - expected.hi[axis]) < 1e-5);
      }
      assert.ok(matte.rgba.every((c, axis) => Math.abs(c - (row.base[axis] ?? -1)) < 1e-6));
    }
  },
);
