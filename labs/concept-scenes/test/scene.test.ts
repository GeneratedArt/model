import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveBrief,
  sourceFor,
  type Feature,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { decodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { box, matte, type Instance } from "../../../bench/procedural-3d/src/mesh.ts";
import {
  assemble,
  inspectScene,
  moveObject,
  sceneFromBrief,
  spatialWords,
  type ObjectNode,
  type SemanticScene,
} from "../src/scene.ts";
import { multiView, visibility } from "../src/proof.ts";

const text = "Three translucent fins around an empty chamber";
const feature = (field: Feature["field"], value: Feature["value"]): Feature => ({
  field,
  value,
  origin: "default",
  sourceSpan: null,
  confidence: "reviewed",
});
const approved = approveBrief(
  {
    version: 1,
    revision: 1,
    source: sourceFor(text, "en", "typed"),
    features: [
      feature("dimensions", 3),
      feature("deliverables", ["scene3d"]),
      feature("subjectCount", 3),
      feature("centreEmpty", true),
    ],
    open: [],
  },
  1,
);
const cream = { ...matte, rgba: [0.7, 0.5, 0.35, 1] } as const;
const object = (
  id: string,
  position: ObjectNode["position"],
  size: ObjectNode["size"] = [0.6, 0.9, 0.34],
): ObjectNode => ({
  id,
  position,
  size,
  parent: null,
  role: "shape",
  source: "procedural",
  form: "box",
  yaw: 0,
  material: "clay",
  locked: false,
});
const base: SemanticScene = {
  version: 1,
  approvedBrief: approved.approvedDigest,
  units: "metres",
  nodes: [],
  relations: [],
  clear: [],
  materials: { clay: cream },
};
const scenes: [
  string,
  readonly ObjectNode[],
  SemanticScene["relations"],
  SemanticScene["clear"],
  number,
][] = [
  [
    "contained form",
    [object("guard", [0, 0, 0], [2, 2, 2]), object("inner", [0, 0, 0])],
    [{ kind: "inside", subject: "inner", object: "guard", margin: 0.1, basis: "world" }],
    [],
    0,
  ],
  [
    "wrong containment",
    [object("guard", [0, 0, 0]), object("inner", [3, 0, 0])],
    [{ kind: "inside", subject: "inner", object: "guard", margin: 0, basis: "world" }],
    [],
    1,
  ],
  [
    "aligned stack",
    [object("base", [0, 0, 0], [1, 0.5, 1]), object("crown", [0, 0.75, 0], [0.5, 1, 0.5])],
    [{ kind: "supported-by", subject: "crown", object: "base", margin: 0, basis: "world" }],
    [],
    0,
  ],
  [
    "off support",
    [object("base", [0, 0, 0], [1, 0.5, 1]), object("crown", [0.9, 0.75, 0])],
    [{ kind: "supported-by", subject: "crown", object: "base", margin: 0, basis: "world" }],
    [],
    1,
  ],
  [
    "front left",
    [object("left", [-1, 0, 0]), object("centre", [0, 0, 0])],
    [{ kind: "left-of", subject: "left", object: "centre", margin: 0.1, basis: "front-view" }],
    [],
    0,
  ],
  [
    "local left rotated",
    [object("above", [0, 0, 1]), { ...object("centre", [0, 0, 0]), yaw: Math.PI / 2 }],
    [{ kind: "left-of", subject: "above", object: "centre", margin: 0.1, basis: "object-local" }],
    [],
    0,
  ],
  [
    "clear chamber",
    [object("one", [-1, 0, 0]), object("two", [1, 0, 0])],
    [],
    [{ id: "chamber", center: [0, 0, 0], size: [0.5, 1, 0.5] }],
    0,
  ],
  [
    "blocked chamber",
    [object("one", [0, 0, 0])],
    [],
    [{ id: "chamber", center: [0, 0, 0], size: [0.5, 1, 0.5] }],
    1,
  ],
  [
    "distant repetition",
    Array.from({ length: 5 }, (_, i) => object(`fin-${i}`, [i, 0, 0])),
    [],
    [],
    0,
  ],
  [
    "parent placement",
    [object("root", [1, 0, 1]), { ...object("handle", [0, 1, 0]), parent: "root" }],
    [],
    [],
    0,
  ],
  [
    "parallel columns",
    [object("lone", [0, 0, 0]), object("upper", [0, 2, 0])],
    [{ kind: "aligned", subject: "upper", object: "lone", margin: 0, basis: "world" }],
    [],
    0,
  ],
  [
    "contradictory placement",
    [object("left", [-1, 0, 0]), object("right", [1, 0, 0])],
    [
      { kind: "left-of", subject: "left", object: "right", margin: 0, basis: "world" },
      { kind: "left-of", subject: "right", object: "left", margin: 0, basis: "world" },
    ],
    [],
    1,
  ],
];
for (const [name, nodes, relations, clear, violations] of scenes)
  test(name, () => {
    const scene = { ...base, nodes, relations, clear };
    const inspected = inspectScene(scene);
    assert.equal(inspected.violations.length, violations);
    const compiled = assemble(scene);
    if (violations > 0) {
      assert.equal(compiled.status, "blocked");
      return;
    }
    assert.equal(compiled.status, "assembled");
    assert.deepEqual(
      decodeGlb(compiled.glb.bytes).instances.map(({ id }) => id),
      nodes.map(({ id }) => id),
    );
    const proof = multiView(compiled.instances);
    assert.equal(proof.views.length, 3);
    assert.ok(proof.views.every((frame) => [...frame.counts.values()].some((n) => n > 0)));
  });
test("approved terms keep count and scale separate and preserve negative space", () => {
  const layout = sceneFromBrief(approved, spatialWords(text), {
    size: [0.4, 1.2, 0.18],
    spacing: 1.6,
    clearance: 1.8,
  });
  assert.equal(layout.scene.nodes.length, 3);
  assert.deepEqual(layout.observations.violations, []);
  assert.equal(spatialWords("a cloud somewhere").status, "unresolved");
  assert.throws(
    () =>
      sceneFromBrief(approved, spatialWords("four fins around an empty chamber"), {
        size: [0.4, 1.2, 0.18],
        spacing: 1.6,
        clearance: 1.8,
      }),
    /brief_count_conflict/u,
  );
});
test("motion is reversible and stable for unrelated nodes", () => {
  const scene = {
    ...base,
    nodes: [object("moving", [0, 0, 0]), { ...object("fixed", [2, 0, 0]), locked: true }],
  };
  const report = inspectScene(scene);
  const edited = moveObject(scene, report.digest, "moving", [0, 1, 0]);
  assert.deepEqual(edited.scene.nodes[1], scene.nodes[1]);
  assert.equal(
    moveObject(edited.scene, edited.inverse.base, edited.inverse.id, edited.inverse.position)
      .digest,
    report.digest,
  );
  assert.throws(
    () => moveObject(scene, report.digest, "fixed", [2, 2, 0]),
    /stale_or_locked_scene_edit/u,
  );
});
test("rejects billboards, unknown provenance, missing materials and wrong units", () => {
  const shape = box([1, 1, 1]),
    flat: Instance = {
      id: "poster",
      mesh: { ...shape, positions: shape.positions.map(([x, y]) => [x, y, 0]) },
      material: matte,
      offset: [0, 0, 0],
    };
  assert.ok((visibility([flat], "front").counts.get("poster") ?? 0) > 0);
  assert.throws(() => multiView([flat]), /billboard_only/u);
  assert.throws(
    () =>
      inspectScene({
        ...base,
        units: "inches",
        nodes: [object("one", [0, 0, 0])],
      } as unknown as SemanticScene),
    /invalid_scene_contract/u,
  );
  assert.throws(
    () => inspectScene({ ...base, nodes: [{ ...object("one", [0, 0, 0]), material: "missing" }] }),
    /invalid_scene_node/u,
  );
  assert.throws(
    () =>
      inspectScene({
        ...base,
        nodes: [{ ...object("one", [0, 0, 0]), source: "downloaded" }],
      } as unknown as SemanticScene),
    /invalid_scene_node/u,
  );
});

test("typed descriptions bind containment, stacks and two left coordinate bases to reviewed anchors", () => {
  const commands = [
    ["two translucent vessels inside an open frame", "inside"],
    ["two opaque blocks stacked on a pedestal", "supported-by"],
    ["two blocks to the viewer's left of a pedestal", "left-of"],
    ["two ribbons to the object's left of a pedestal", "left-of"],
  ] as const;
  for (const [command, kind] of commands) {
    const brief = approveBrief(
      {
        version: 1,
        revision: 1,
        source: sourceFor(command, "en", "typed"),
        features: [
          feature("dimensions", 3),
          feature("deliverables", ["scene3d"]),
          feature("subjectCount", 2),
        ],
        open: [],
      },
      1,
    );
    const words = spatialWords(command);
    const scale = { size: [0.45, 0.8, 0.28], spacing: 0.7, clearance: 0.13 } as const;
    assert.throws(() => sceneFromBrief(brief, words, scale), /unreviewed_anchor_scale/u);
    const layout = sceneFromBrief(brief, words, {
      ...scale,
      anchorSize: [2, 1.8, 0.85],
      anchorYaw: 0.54,
    });
    assert.equal(layout.scene.nodes.length, 3);
    assert.equal(layout.scene.relations.filter((relation) => relation.kind === kind).length, 2);
    assert.deepEqual(layout.observations.violations, []);
    const compiled = assemble(layout.scene);
    assert.equal(compiled.status, "assembled");
    assert.ok(decodeGlb(compiled.glb.bytes).instances[0]?.yaw);
  }
  assert.equal(spatialWords("two blocks left of a pedestal").status, "unresolved");
  assert.equal(spatialWords("one fins around an empty chamber").status, "unresolved");
});

test("a tilted poster still fails depth validation and edits must preserve a rotated enclosure", () => {
  const card = { ...object("card", [0.35, 0, 0.97], [0.24, 0.24, 0.24]), parent: "holder" };
  const holder = { ...object("holder", [0, 0, 0], [1, 1, 2]), yaw: Math.PI / 3 };
  const scene: SemanticScene = {
    ...base,
    nodes: [holder, card],
    relations: [
      { kind: "inside", subject: card.id, object: holder.id, margin: 0, basis: "object-local" },
    ],
  };
  const proof = inspectScene(scene);
  assert.equal(proof.violations.length, 1);
  const mesh = {
    positions: [
      [0, 0, 0],
      [1, 0, 1],
      [1, 1, 2],
    ] as const,
    normals: [] as const,
    uv: [] as const,
    indices: [0, 1, 2],
  };
  assert.throws(
    () => multiView([{ id: "tilted", mesh, offset: [0, 0, 0], material: matte, yaw: 0.5 }]),
    /billboard_only/u,
  );
  assert.throws(
    () =>
      inspectScene({
        ...scene,
        nodes: [holder, { ...card, modelUri: "unreviewed" }],
      } as SemanticScene),
    /invalid_scene_node/u,
  );
});

test("artifact delivery retains camera certificates and bounds a separately approved local fixture", async () => {
  const { deliverScene, compareObjectFixture } = await import("../src/delivery.ts");
  const { encodeGlb } = await import("../../../bench/procedural-3d/src/gltf.ts");
  const { foldedPanel } = await import("../../../bench/procedural-3d/src/mesh.ts");
  const layout = sceneFromBrief(approved, spatialWords(text), {
    size: [0.4, 1.2, 0.18],
    spacing: 1.6,
    clearance: 1.8,
  });
  const delivery = deliverScene(layout.scene);
  assert.equal(delivery.status, "assembled");
  assert.ok(delivery.cameraTests.every((v) => v.outsideFrame + v.depthClipped === 0));
  assert.deepEqual(
    delivery.proof.views.map(({ counts }) => [...counts]),
    delivery.readback.views.map(({ counts }) => [...counts]),
  );
  const specimen = encodeGlb(
    [
      {
        id: "folded-alternative",
        mesh: foldedPanel(0.35, 1.1, 0.05, 3, 0.1),
        material: matte,
        offset: [0, 0, 0],
      },
    ],
    true,
  );
  const grants = {
    approval: "synthetic-original-offline-fixture",
    brief: layout.scene.approvedBrief,
    digest: specimen.digest,
    bounds: [0.4, 1.2, 0.18],
  } as const;
  const observed = compareObjectFixture(layout.scene, specimen.bytes, grants);
  assert.equal(observed.generatorExecution, "unmeasured");
  assert.equal(observed.baseline.length, 3);
  assert.ok(observed.candidate.triangles > 100);
  assert.throws(
    () =>
      compareObjectFixture(layout.scene, specimen.bytes, { ...grants, bounds: [0.4, 1.2, 0.04] }),
    /object_fixture_bounds/u,
  );
  assert.throws(
    () => compareObjectFixture(layout.scene, specimen.bytes, { ...grants, brief: "unreviewed" }),
    /unapproved_object_fixture/u,
  );
});
