"""Editable Geometry Nodes ring for Blender 4.3."""

import bpy


def create_ring(settings):
    NAME = "CreativeRingNodes"
    if bpy.data.objects.get(NAME) is not None:
        raise RuntimeError("fixture_object_exists")
    carrier = bpy.data.meshes.new(NAME + "Mesh")
    obj = bpy.data.objects.new(NAME, carrier)
    obj["stable_id"] = "ring-node-carrier"
    bpy.context.scene.collection.objects.link(obj)
    bpy.context.scene.unit_settings.system = "METRIC"
    bpy.context.scene.unit_settings.scale_length = 1.0
    tree = bpy.data.node_groups.new(NAME, "GeometryNodeTree")
    tree.interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
    for name, socket, value, low, high in [
        ("Count", "NodeSocketInt", settings["count"], 3, 32),
        ("Spacing", "NodeSocketFloat", settings["spacing"], 0.1, 4.0),
        ("Size", "NodeSocketFloat", settings["scale"], 0.1, 3.0),
    ]:
        param = tree.interface.new_socket(name=name, in_out="INPUT", socket_type=socket)
        param.default_value = value
        param.min_value = low
        param.max_value = high

    inputs = tree.nodes.new("NodeGroupInput")
    out = tree.nodes.new("NodeGroupOutput")
    circle = tree.nodes.new("GeometryNodeMeshCircle")
    radius = tree.nodes.new("ShaderNodeMath")
    radius.operation = "MULTIPLY"
    normalize = tree.nodes.new("ShaderNodeMath")
    normalize.operation = "MULTIPLY"
    normalize.inputs[1].default_value = 0.15915494309189535
    cube = tree.nodes.new("GeometryNodeMeshCube")
    combine = tree.nodes.new("ShaderNodeCombineXYZ")
    shift = tree.nodes.new("ShaderNodeCombineXYZ")
    half = tree.nodes.new("ShaderNodeMath")
    half.operation = "MULTIPLY"
    half.inputs[1].default_value = 0.5
    translate = tree.nodes.new("GeometryNodeTransform")
    instance = tree.nodes.new("GeometryNodeInstanceOnPoints")
    set_material = tree.nodes.new("GeometryNodeSetMaterial")
    mat = bpy.data.materials.new("fixture-" + settings["role"])
    mat.diffuse_color = settings["rgba"]
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = mat.diffuse_color
    shader.inputs["Roughness"].default_value = settings["roughness"]
    shader.inputs["Metallic"].default_value = settings["metallic"]
    set_material.inputs["Material"].default_value = mat
    link = tree.links.new
    link(inputs.outputs["Count"], circle.inputs["Vertices"])
    link(inputs.outputs["Count"], radius.inputs[0])
    link(inputs.outputs["Spacing"], radius.inputs[1])
    link(radius.outputs[0], normalize.inputs[0])
    link(normalize.outputs[0], circle.inputs["Radius"])
    for axis in ("X", "Y", "Z"):
        link(inputs.outputs["Size"], combine.inputs[axis])
    link(combine.outputs[0], cube.inputs["Size"])
    link(inputs.outputs["Size"], half.inputs[0])
    link(half.outputs[0], shift.inputs["Z"])
    link(shift.outputs[0], translate.inputs["Translation"])
    link(cube.outputs["Mesh"], set_material.inputs["Geometry"])
    link(set_material.outputs["Geometry"], translate.inputs["Geometry"])
    link(circle.outputs["Mesh"], instance.inputs["Points"])
    link(translate.outputs["Geometry"], instance.inputs["Instance"])
    realize = tree.nodes.new("GeometryNodeRealizeInstances")
    link(instance.outputs["Instances"], realize.inputs["Geometry"])
    link(realize.outputs["Geometry"], out.inputs["Geometry"])
    modifier = obj.modifiers.new(NAME, "NODES")
    modifier.node_group = tree
    return obj, modifier
