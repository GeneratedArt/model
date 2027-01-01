import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeGlb } from "../src/gltf.ts";
import { box, foldedPanel, lathe, matte, surface, sweep, type Instance } from "../src/mesh.ts";
import { bounds3, placePoint } from "../src/vector.ts";
import { withTangents } from "../src/tangents.ts";
import { wovenTexture } from "../src/texture.ts";

const script = `import json, sys
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=sys.argv[-1])
first = [len(bpy.data.meshes), len(bpy.data.images)]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=sys.argv[-1])
assert first == [len(bpy.data.meshes), len(bpy.data.images)]
bpy.context.view_layer.update()
objects = []
for obj in bpy.context.scene.objects:
    if obj.type != "MESH":
        continue
    points = [obj.matrix_world @ vertex.co for vertex in obj.data.vertices]
    y_up = [(v.x, v.z, -v.y) for v in points]
    material = obj.data.materials[0]
    paint = next(node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
    images = [node.image for node in material.node_tree.nodes if node.type == "TEX_IMAGE"]
    objects.append({
        "name": obj.name, "id": obj.get("semanticId"), "triangles":len(obj.data.polygons),
        "lo": [min(p[axis] for p in y_up) for axis in range(3)],
        "hi": [max(p[axis] for p in y_up) for axis in range(3)],
        "base": list(paint.inputs["Base Color"].default_value),
        "textures": [{"space": im.colorspace_settings.name, "size": list(im.size),
                      "range": max(list(im.pixels)[0::4])-min(list(im.pixels)[0::4])} for im in images],
        "baseLinks": [link.from_node.type for link in paint.inputs["Base Color"].links],
        "roughness": paint.inputs["Roughness"].default_value,
        "metallic": paint.inputs["Metallic"].default_value,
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
      {
        id: "fold",
        mesh: withTangents(foldedPanel(1.0, 1.4, 0.13, 3, 0.25)),
        offset: [0.7, 0.8, 1.6],
        yaw: 0.61,
        material: {
          ...matte,
          rgba: [1, 1, 1, 1],
          baseTexture: wovenTexture({
            size: 32,
            repeats: 4,
            thread: [0.64, 0.4, 0.14],
            ground: [0.1, 0.05, 0.025],
          }),
        },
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
      textures: { space: string; size: number[]; range: number }[];
      baseLinks: string[];
      roughness: number;
      metallic: number;
    }[];
    assert.deepEqual(observed.map(({ id }) => id).sort(), parts.map(({ id }) => id).sort());
    for (const part of parts) {
      const row = observed.find(({ id }) => id === part.id);
      assert.ok(row);
      const expected = bounds3(
        part.mesh.positions.map((p) => placePoint(p, part.offset, part.yaw)),
      );
      assert.equal(row.name, part.id);
      assert.equal(row.triangles, part.mesh.indices.length / 3);
      for (const axis of [0, 1, 2] as const) {
        assert.ok(Math.abs((row.lo[axis] ?? Infinity) - expected.lo[axis]) < 1e-5);
        assert.ok(Math.abs((row.hi[axis] ?? Infinity) - expected.hi[axis]) < 1e-5);
      }
      assert.ok(Math.abs(row.roughness - part.material.roughness) < 1e-6);
      assert.ok(Math.abs(row.metallic - part.material.metallic) < 1e-6);
      if (part.material.baseTexture) {
        assert.deepEqual(row.baseLinks, ["TEX_IMAGE"]);
        assert.equal(row.textures.length, 1);
        const texture = row.textures[0];
        assert.ok(texture);
        assert.equal(texture.space, "sRGB");
        assert.deepEqual(texture.size, [32, 32]);
        assert.ok(texture.range > 0.2);
      } else {
        assert.equal(row.textures.length, 0);
        assert.ok(
          part.material.rgba.every((c, axis) => Math.abs(c - (row.base[axis] ?? -1)) < 1e-6),
        );
      }
    }
  },
);
