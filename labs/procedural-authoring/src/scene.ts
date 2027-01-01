import { structuredDigest } from "../../../packages/contracts/src/index.ts";

export type Form = "ring" | "terrain" | "ribbon";
export type AuthoringTarget = "blender-python" | "geometry-nodes" | "vex";
export interface Controls {
  readonly version: 1;
  readonly form: Form;
  readonly count: number;
  readonly spacing: number;
  readonly scale: number;
  readonly time: number;
  readonly material: "paper" | "metal" | "ink";
}
type Point = readonly [number, number, number];
type Face = readonly number[];
export interface ObjectSpec {
  readonly id: string;
  readonly position: Point;
  readonly vertices: readonly Point[];
  readonly faces: readonly Face[];
  readonly material: Controls["material"];
}

const roles = {
  paper: [0.63, 0.54, 0.39],
  metal: [0.29, 0.37, 0.46],
  ink: [0.04, 0.09, 0.12],
} as const;

export function sceneMaterial(role: Controls["material"]) {
  return {
    rgba: [...roles[role], 1] as const,
    roughness: role === "metal" ? 0.32 : 0.72,
    metallic: role === "metal" ? 0.7 : 0,
    colorSpace: "linear-srgb" as const,
  };
}

function blenderPaint(role: Controls["material"]) {
  const { rgba, metallic, roughness } = sceneMaterial(role);
  return `mat = bpy.data.materials.new("fixture-${role}")
mat.diffuse_color = ${JSON.stringify(rgba)}
mat.use_nodes = True
shader = mat.node_tree.nodes.get("Principled BSDF")
shader.inputs["Base Color"].default_value = mat.diffuse_color
shader.inputs["Roughness"].default_value = ${roughness}
shader.inputs["Metallic"].default_value = ${metallic}`;
}

export function makeScene(controls: Controls) {
  const keys = ["version", "form", "count", "spacing", "scale", "time", "material"];
  if (
    (controls.version as unknown) !== 1 ||
    Object.keys(controls).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(controls, key)) ||
    !["ring", "terrain", "ribbon"].includes(controls.form) ||
    !Object.hasOwn(roles, controls.material) ||
    !Number.isSafeInteger(controls.count) ||
    controls.count < 3 ||
    controls.count > 32 ||
    !Number.isFinite(controls.spacing) ||
    controls.spacing < 0.1 ||
    controls.spacing > 4 ||
    !Number.isFinite(controls.scale) ||
    controls.scale < 0.1 ||
    controls.scale > 3 ||
    !Number.isFinite(controls.time) ||
    controls.time < 0 ||
    controls.time > 60
  )
    throw new Error("invalid_scene_controls");

  const { count, spacing, scale, material, time } = controls;
  const objects: ObjectSpec[] = [];
  if (controls.form === "ring") {
    const radius = (count * spacing) / (2 * Math.PI);
    const h = scale / 2;
    const vertices: Point[] = [
      [-h, -h, -h],
      [h, -h, -h],
      [h, h, -h],
      [-h, h, -h],
      [-h, -h, h],
      [h, -h, h],
      [h, h, h],
      [-h, h, h],
    ];
    const faces = [
      [0, 3, 2, 1],
      [4, 5, 6, 7],
      [0, 1, 5, 4],
      [1, 2, 6, 5],
      [2, 3, 7, 6],
      [3, 0, 4, 7],
    ];
    for (let i = 0; i < count; i++) {
      const t = i * ((2 * Math.PI) / count);
      objects.push({
        id: `ring-form-${i}`,
        vertices,
        faces,
        material,
        position: [radius * Math.cos(t), radius * Math.sin(t), h],
      });
    }
  } else {
    const vertices: Point[] = [];
    const faces: Face[] = [];
    const rows = controls.form === "terrain" ? count : 2;
    for (let row = 0; row < rows; row++)
      for (let x = 0; x < count; x++) {
        const span = (x - (count - 1) / 2) * spacing;
        const across = (row - (rows - 1) / 2) * spacing;
        vertices.push([span, across, Math.sin(span * 0.7 + time) * Math.cos(across * 0.6) * scale]);
        const offset = row * count + x;
        if (row > 0 && x > 0) faces.push([offset - count - 1, offset - count, offset, offset - 1]);
      }
    objects.push({ id: `${controls.form}-mesh`, vertices, faces, material, position: [0, 0, 0] });
  }
  const minimum = [Infinity, Infinity, Infinity],
    maximum = [-Infinity, -Infinity, -Infinity];
  for (const object of objects)
    for (const vertex of object.vertices) {
      for (let axis = 0; axis < 3; axis++) {
        const world = (vertex[axis] ?? 0) + (object.position[axis] ?? 0);
        minimum[axis] = Math.min(minimum[axis] ?? Infinity, world);
        maximum[axis] = Math.max(maximum[axis] ?? -Infinity, world);
      }
    }
  const contract = {
    basis: "right-handed-z-up",
    units: "metres",
    materialSpace: "linear-srgb",
    controls,
    objects,
    expectedBounds: { minimum, maximum },
    camera: { projection: "orthographic", axis: "top" },
  };
  return { ...contract, digest: structuredDigest("procedural-authoring/v1/scene", contract) };
}

function directSource(objects: readonly ObjectSpec[], material: Controls["material"]) {
  const records = JSON.stringify(objects);
  return `import bpy

# Original generated scene. Run in an approved empty workspace.
NAME = "CreativeFixture"
if bpy.data.collections.get(NAME) is not None:
    raise RuntimeError("fixture_collection_exists")
collection = bpy.data.collections.new(NAME)
bpy.context.scene.collection.children.link(collection)
${blenderPaint(material)}

for spec in ${records}:
    mesh = bpy.data.meshes.new(spec["id"] + "-mesh")
    mesh.from_pydata(spec["vertices"], [], spec["faces"])
    mesh.update()
    mesh.materials.append(mat)
    obj = bpy.data.objects.new(spec["id"], mesh)
    obj["stable_id"] = spec["id"]
    collection.objects.link(obj)
    obj.location = spec["position"]
`;
}

function ringNodes(controls: Controls) {
  return `import bpy

# Blender 4.3 Geometry Nodes. Modifier inputs remain editable.
NAME = "CreativeRingNodes"
if bpy.data.objects.get(NAME) is not None:
    raise RuntimeError("fixture_object_exists")
carrier = bpy.data.meshes.new(NAME + "Mesh")
obj = bpy.data.objects.new(NAME, carrier)
obj["stable_id"] = "ring-node-carrier"
bpy.context.scene.collection.objects.link(obj)
tree = bpy.data.node_groups.new(NAME, "GeometryNodeTree")
tree.interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
for name, socket, value, low, high in [
    ("Count", "NodeSocketInt", ${controls.count}, 3, 32),
    ("Spacing", "NodeSocketFloat", ${controls.spacing}, 0.1, 4.0),
    ("Size", "NodeSocketFloat", ${controls.scale}, 0.1, 3.0),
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
${blenderPaint(controls.material)}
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
link(instance.outputs["Instances"], out.inputs["Geometry"])
modifier = obj.modifiers.new(NAME, "NODES")
modifier.node_group = tree
`;
}

export function emitScene(controls: Controls, target: AuthoringTarget, version: string) {
  const scene = makeScene(controls);
  if (
    !["blender-python", "geometry-nodes", "vex"].includes(target) ||
    (target === "vex" ? version !== "20.5" : version !== "4.3")
  )
    return { status: "blocked" as const, losses: ["target_version_unavailable"] };
  if (target === "geometry-nodes" && controls.form !== "ring")
    return { status: "blocked" as const, losses: ["node_graph_only_supports_ring"] };
  if (target === "vex" && controls.form === "ring")
    return { status: "blocked" as const, losses: ["point_wrangle_cannot_author_scene_objects"] };
  const code =
    target === "blender-python"
      ? directSource(scene.objects, controls.material)
      : target === "geometry-nodes"
        ? ringNodes(controls)
        : `// Per-point height only. The licensed host supplies the original geometry and parameters.
@P.y = sin(@P.x * 0.7 + chf("time")) * cos(@P.z * 0.6) * chf("scale");
`;
  return {
    status: "generated" as const,
    target,
    version,
    scene,
    code,
    nativeArtifact: target === "vex" ? "point-wrangle.vex" : "fixture.py",
    qualification: target === "vex" ? "research_only" : "source_generated",
    interchange:
      target === "vex"
        ? null
        : {
            format: "glTF 2.0",
            selection: "fixture collection only",
            basis: "right-handed-y-up",
            readBackRequired: true,
            preserves: ["mesh", "transform", "material-role"],
          },
    losses:
      target === "geometry-nodes"
        ? ["gltf_export_flattens_node_graph", "instance_ids_need_host_observation"]
        : target === "vex"
          ? ["host_geometry_required", "z_up_maps_to_y_up", "no_scene_export"]
          : ["gltf_export_flattens_object_construction"],
    evidence: { syntaxChecked: null, hostExecuted: null, interchangeVerified: null },
    digest: structuredDigest("procedural-authoring/v1/source", {
      target,
      version,
      scene: scene.digest,
      code,
    }),
  };
}

export function reviseScene(
  original: Controls,
  edit: {
    readonly base: string;
    readonly field: "count" | "spacing" | "scale" | "time";
    readonly value: number;
  },
) {
  const before = makeScene(original);
  if (before.digest !== edit.base) throw new Error("stale_scene_edit");
  if (!(["count", "spacing", "scale", "time"] as const).includes(edit.field))
    throw new Error("uneditable_scene_property");
  const controls = { ...original, [edit.field]: edit.value };
  const after = makeScene(controls);
  const previous = new Set(before.objects.map(({ id }) => id));
  return {
    scene: after,
    retained: after.objects.filter(({ id }) => previous.has(id)).map(({ id }) => id),
    inverse: { base: after.digest, field: edit.field, value: original[edit.field] },
  };
}

export function compareScene(
  expected: ReturnType<typeof makeScene>,
  observed: readonly ObjectSpec[],
) {
  const failures = new Set<string>();
  const byId = new Map(observed.map((object) => [object.id, object]));
  if (byId.size !== observed.length || byId.size !== expected.objects.length)
    failures.add("object_identity");
  for (const object of expected.objects) {
    const result = byId.get(object.id);
    if (result === undefined) {
      failures.add("object_identity");
      continue;
    }
    if (result.material !== object.material) failures.add("material_role");
    if (
      JSON.stringify(result.faces) !== JSON.stringify(object.faces) ||
      result.vertices.length !== object.vertices.length
    ) {
      failures.add("topology");
    }
    if (
      result.position.some(
        (value, axis) =>
          !Number.isFinite(value) || Math.abs(value - (object.position[axis] ?? 0)) > 1e-5,
      )
    ) {
      failures.add("transform");
    }
    if (
      object.vertices.some((point, index) =>
        point.some((value, axis) => {
          const actual = result.vertices[index]?.[axis];
          const position = result.position[axis];
          return (
            actual === undefined ||
            position === undefined ||
            !Number.isFinite(actual + position) ||
            Math.abs(actual + position - value - (object.position[axis] ?? 0)) > 1e-5
          );
        }),
      )
    )
      failures.add("world_geometry");
  }
  return {
    status: failures.size === 0 ? ("matches" as const) : ("differs" as const),
    failures: [...failures],
    toleranceMetres: 1e-5,
  };
}
