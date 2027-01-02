"""Run only the checked-in Blender Geometry Nodes ring and reopen its own files."""

import argparse
import json
from pathlib import Path
import sys

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True
from blender_ring import create_ring


def observe():
    obj = bpy.data.objects["CreativeRingNodes"]
    modifier = obj.modifiers["CreativeRingNodes"]
    sockets = {
        item.name: item.identifier
        for item in modifier.node_group.interface.items_tree
        if item.item_type == "SOCKET" and item.in_out == "INPUT"
    }
    evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    mesh = evaluated.to_mesh()
    try:
        mesh.calc_loop_triangles()
        used_materials = sorted({polygon.material_index for polygon in mesh.polygons})
        return {
            "carrier": obj["stable_id"],
            "sockets": sockets,
            "controls": {name: modifier[socket] for name, socket in sockets.items()},
            "vertices": [list(evaluated.matrix_world @ vertex.co) for vertex in mesh.vertices],
            "triangles": len(mesh.loop_triangles),
            "units": bpy.context.scene.unit_settings.system,
            "unitScale": bpy.context.scene.unit_settings.scale_length,
            "materials": [{
                "role": mat.name,
                "rgba": list(mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value),
                "metallic": mat.node_tree.nodes["Principled BSDF"].inputs["Metallic"].default_value,
                "roughness": mat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value,
            } for mat in (mesh.materials[index] for index in used_materials)],
        }
    finally:
        evaluated.to_mesh_clear()


def save_and_reopen(path):
    bpy.ops.wm.save_as_mainfile(filepath=str(path), compress=True)
    bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False)


def set_size(size, socket):
    obj = bpy.data.objects["CreativeRingNodes"]
    obj.modifiers["CreativeRingNodes"][socket] = size
    obj.update_tag()
    bpy.context.view_layer.update()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("workspace", type=Path)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    if not args.workspace.is_dir() or any(args.workspace.iterdir()):
        raise RuntimeError("expected_empty_workspace")
    if bpy.app.version[:2] != (4, 3):
        raise RuntimeError("expected_blender_4_3")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    settings = {
        "count": 8, "spacing": 0.6, "scale": 0.4,
        "role": "metal", "rgba": [0.29, 0.37, 0.46, 1],
        "metallic": 0.7, "roughness": 0.32,
    }
    create_ring(settings)
    original = observe()
    save_and_reopen(args.workspace / "original.blend")
    reopened = observe()
    set_size(0.8, reopened["sockets"]["Size"])
    save_and_reopen(args.workspace / "revised.blend")
    revised = observe()
    set_size(original["controls"]["Size"], revised["sockets"]["Size"])
    save_and_reopen(args.workspace / "restored.blend")
    restored = observe()
    receipt = {
        "blender": bpy.app.version_string,
        "observations": [original, reopened, revised, restored],
    }
    (args.workspace / "observations.json").write_text(json.dumps(receipt), encoding="utf-8")


if __name__ == "__main__":
    main()
