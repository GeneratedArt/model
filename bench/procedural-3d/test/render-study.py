"""Render this repository's locally exported synthetic GLB fixtures in Blender Cycles CPU."""

import hashlib
import json
import math
import os
from pathlib import Path
import resource
import sys
import time

import bpy
from mathutils import Vector


def coords(point):
    x, y, z = point
    return Vector((x, -z, y))


def load_original(asset, directory):
    manifest_path = asset.with_suffix(".json")
    if (
        asset.stat().st_size > 32 * 1024**2
        or manifest_path.stat().st_size > 2 * 1024**2
    ):
        raise ValueError("fixture_budget")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    digest = "sha256:" + hashlib.sha256(asset.read_bytes()).hexdigest()
    if (
        manifest["version"] != 1
        or manifest["scope"] != "original-fictional-fixture"
        or digest != manifest["assetDigest"]
    ):
        raise ValueError("fixture_identity")
    start = time.perf_counter()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(asset))
    bpy.context.view_layer.update()
    world = bpy.context.scene
    world.render.engine = "CYCLES"
    world.cycles.device = "CPU"
    world.cycles.samples = 32
    world.cycles.seed = 638
    world.cycles.use_denoising = False
    world.render.resolution_x = 480
    world.render.resolution_y = 360
    world.render.resolution_percentage = 100
    world.render.threads_mode = "FIXED"
    world.render.threads = 3
    world.view_settings.view_transform = manifest["colorView"]
    world.view_settings.exposure = manifest["lightRig"]["exposure"]
    world.render.image_settings.file_format = "PNG"
    world.render.film_transparent = False
    objects = [obj for obj in world.objects if obj.type == "MESH"]
    if {obj.get("semanticId") for obj in objects} != set(manifest["geometry"]["ids"]):
        raise ValueError("fixture_semantic_ids")
    total = sum(len(obj.data.polygons) for obj in objects)
    if total != manifest["geometry"]["triangles"]:
        raise ValueError("fixture_triangle_count")
    material_nodes = [
        node
        for obj in objects
        for mat in obj.data.materials
        for node in mat.node_tree.nodes
        if node.type == "TEX_IMAGE"
    ]
    texture_names = {node.image.name for node in material_nodes if node.image}
    sizes = {tuple(node.image.size) for node in material_nodes if node.image}
    if texture_names and {
        node.image.colorspace_settings.name for node in material_nodes if node.image
    } != {"sRGB"}:
        raise ValueError("fixture_texture_colorspace")
    if len(texture_names) != manifest["geometry"]["textureCount"]:
        raise ValueError("fixture_texture_count")
    geometry = {
        "objects": len(objects),
        "triangles": total,
        "textureImages": len(texture_names),
        "textureDimensions": sorted(sizes),
        "elapsedSeconds": time.perf_counter() - start,
    }

    light = manifest["lightRig"]
    world.world = bpy.data.worlds.new("bounded-study-environment")
    world.world.use_nodes = True
    sky = world.world.node_tree.nodes["Background"]
    sky.inputs["Color"].default_value = (*light["ambient"], 1)
    sky.inputs["Strength"].default_value = 0.42
    source = bpy.data.lights.new("study-directional", "SUN")
    source.color = tuple(v / max(light["key"]) for v in light["key"])
    source.angle = 0.14
    sun = bpy.data.objects.new("study-directional", source)
    world.collection.objects.link(sun)
    sun.rotation_euler = (
        (-coords(light["towardsKey"])).to_track_quat("-Z", "Y").to_euler()
    )
    data = bpy.data.cameras.new("study-camera")
    camera = bpy.data.objects.new("study-camera", data)
    world.collection.objects.link(camera)
    world.camera = camera
    data.sensor_fit = "HORIZONTAL"

    directory.mkdir()
    results = {}
    chosen = [manifest["cameras"][i] for i in [1, 4]] + [
        camera for camera in manifest["cameras"] if camera["id"] == "walk-8"
    ]
    for name, pose, gain in [
        *[(item["id"], item, max(light["key"])) for item in chosen],
        ("ambient", chosen[0], 0),
    ]:
        if not name.replace("-", "").isalnum() or not 15 <= pose["fov"] <= 110:
            raise ValueError("fixture_camera")
        camera.location = coords(pose["eye"])
        camera.rotation_euler = (
            (coords(pose["target"]) - camera.location)
            .to_track_quat("-Z", "Y")
            .to_euler()
        )
        # Fix the vertical field of view regardless of sensor fit and output aspect.
        data.angle = 2 * math.atan(
            math.tan(math.radians(pose["fov"]) / 2) * (480 / 360)
        )
        data.clip_start = pose["near"]
        data.clip_end = pose["far"]
        source.energy = gain
        path = directory / (name + ".png")
        world.render.filepath = str(path)
        render_start = time.perf_counter()
        bpy.ops.render.render(write_still=True)
        results[name] = {
            "digest": "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest(),
            "elapsedSeconds": time.perf_counter() - render_start,
            "camera": pose["id"],
            "keyEnergy": gain,
        }
    return {
        "version": 1,
        "revision": manifest["revision"],
        "assetDigest": digest,
        "evidenceClass": "synthetic",
        "blender": bpy.app.version_string,
        "backend": "cycles-cpu",
        "geometry": geometry,
        "renders": results,
        "peakRssKiB": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
    }


if __name__ == "__main__":
    os.umask(0o077)
    asset_path, report_dir = map(
        lambda value: Path(value).resolve(), sys.argv[sys.argv.index("--") + 1 :]
    )
    result = load_original(asset_path, report_dir)
    (report_dir / "blender.json").write_text(
        json.dumps(result, indent=2, allow_nan=False) + "\n"
    )
