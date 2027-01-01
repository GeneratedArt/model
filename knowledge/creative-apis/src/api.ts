import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { TARGET_CATALOGUE, type TargetProfile } from "../../creative-runtimes/src/profiles.ts";
import { API_SOURCE_PINS, type ApiSourcePin } from "./source-pins.ts";
import { indexFixture, type Grammar } from "./index-fixture.ts";

export interface ApiRecord {
  readonly version: 1;
  readonly id: string;
  readonly profile: string;
  readonly profileVersion: string;
  readonly symbol: string;
  readonly signature: string;
  readonly lifecycle: string;
  readonly effect: string;
  readonly scope: string;
  readonly units: string;
  readonly coordinates: string;
  readonly color: string;
  readonly precision: string;
  readonly seed: string;
  readonly allowedUse: "reference";
  readonly source: {
    readonly url: string;
    readonly revision: string;
    readonly locator: string;
    readonly release?: ApiSourcePin;
  };
  readonly example: string;
  readonly diagnostic: string;
  readonly contrast: string;
}

export interface Review {
  readonly recordDigest: string;
  readonly sourceRevision: string;
  readonly disposition: "approved" | "withdrawn";
}

const profileById = new Map(TARGET_CATALOGUE.profiles.map((profile) => [profile.id, profile]));

type Entry = readonly [
  id: string,
  profileId: string,
  symbol: string,
  signature: string,
  lifecycle: string,
  basis: string,
  example: string,
  locator: string,
  distinction: string,
];

const ENTRIES: readonly Entry[] = [
  [
    "p5-setup",
    "p5",
    "setup",
    "setup()",
    "single initialization callback",
    "canvas CSS pixels",
    "p.setup = () => p.createCanvas(160, 90);",
    "setup",
    "Canvas does not call an artist setup function.",
  ],
  [
    "p5-rotate",
    "p5",
    "rotate",
    "rotate(angle)",
    "current draw transform",
    "radians by default",
    "p.rotate(Math.PI / 6);",
    "rotate",
    "Processing angle transformations also require an explicit coordinate convention.",
  ],
  [
    "p5-color",
    "p5",
    "color",
    "color(value)",
    "create a color value",
    "CSS hex example",
    'const ink = p.color("#85e2ca");',
    "color",
    "GLSL samples normalized components rather than CSS strings.",
  ],
  [
    "p5-seed",
    "p5",
    "randomSeed",
    "randomSeed(seed)",
    "set stream once before draws",
    "whole number seed",
    "p.randomSeed(17);",
    "randomSeed",
    "The framework stream does not match py5 or a shader hash.",
  ],
  [
    "p5-dpi",
    "p5",
    "pixelDensity",
    "pixelDensity(density)",
    "configure backing store",
    "device pixels per logical pixel",
    "p.pixelDensity(1);",
    "pixelDensity",
    "CSS width alone does not pin raster size.",
  ],
  [
    "canvas-reset",
    "canvas",
    "setTransform",
    "setTransform(a,b,c,d,e,f)",
    "replaces current matrix",
    "e and f are translations",
    "ctx.setTransform(1, 0, 0, 1, 12, 8);",
    "dom-context-2d-settransform",
    "Processing translate composes with the current matrix.",
  ],
  [
    "canvas-arc",
    "canvas",
    "arc",
    "arc(x,y,r,start,end)",
    "append to current path",
    "radii in pixels and angles in radians",
    "ctx.arc(20, 20, 8, 0, Math.PI * 2);",
    "dom-context-2d-arc",
    "Processing ellipse receives a width, not a radius.",
  ],
  [
    "canvas-alpha",
    "canvas",
    "globalAlpha",
    "globalAlpha = number",
    "affects subsequent compositing",
    "normalized opacity",
    "ctx.globalAlpha = 0.5;",
    "dom-context-2d-globalalpha",
    "Processing fill alpha defaults to a 0–255 scale.",
  ],
  [
    "canvas-pixels",
    "canvas",
    "getImageData",
    "getImageData(x,y,w,h)",
    "read pixels without the transform",
    "backing-store pixels",
    "const strip = ctx.getImageData(0, 0, 8, 1);",
    "dom-context-2d-getimagedata",
    "A screen-space transform does not move this sampled tile.",
  ],
  [
    "svg-viewbox",
    "typed-svg",
    "viewBox",
    "viewBox = minX minY width height",
    "maps user coordinates",
    "user-space units",
    'svg.setAttribute("viewBox", "0 0 160 90");',
    "ViewBoxAttribute",
    "CSS dimensions alone do not describe the internal basis.",
  ],
  [
    "svg-transform",
    "typed-svg",
    "transform",
    "transform = rotate(angle)",
    "element-local transform",
    "degrees",
    'shape.setAttribute("transform", "rotate(25)");',
    "TransformAttribute",
    "Canvas rotate accepts radians.",
  ],
  [
    "three-world",
    "three",
    "localToWorld",
    "localToWorld(vector)",
    "transform a point",
    "world units, right-handed",
    "mesh.localToWorld(point);",
    "localToWorld",
    "Adding position ignores parent rotation and scale.",
  ],
  [
    "three-dispose",
    "three",
    "dispose",
    "BufferGeometry.dispose()",
    "release graphics buffers",
    "host owns GPU resource lifetime",
    "geometry.dispose();",
    "dispose",
    "Removing a mesh does not dispose all assets it used.",
  ],
  [
    "three-color",
    "three",
    "Color",
    "Color(hex)",
    "construct working-space color",
    "sRGB hex input with default color management",
    "const ink = new THREE.Color(0x85e2ca);",
    "Color",
    "Normalized shader components alone do not establish linear-light semantics.",
  ],
  [
    "java-settings",
    "processing",
    "settings",
    "void settings()",
    "configure renderer dimensions before setup",
    "logical pixels",
    "void settings() { size(160, 90); }",
    "settings_",
    "p5 instance mode configures createCanvas from setup.",
  ],
  [
    "java-ellipse",
    "processing",
    "ellipse",
    "ellipse(float,float,float,float)",
    "draw in current frame",
    "width and height, pixels",
    "ellipse(25, 30, 12, 12);",
    "ellipse_",
    "Canvas arc takes a radius.",
  ],
  [
    "java-clock",
    "processing",
    "frameCount",
    "int frameCount",
    "framework frame count",
    "draw normally begins at frame one",
    "int logicalFrame = frameCount - 1;",
    "frameCount",
    "A shader frame-index uniform starts where its host sets it.",
  ],
  [
    "java-matrix",
    "processing",
    "pushMatrix",
    "pushMatrix()",
    "save transform before drawing",
    "matrix stack",
    "pushMatrix(); translate(12, 8); popMatrix();",
    "pushMatrix_",
    "Canvas save also preserves styling and clipping state.",
  ],
  [
    "py5-settings",
    "py5",
    "settings",
    "def settings():",
    "configure dimensions before setup",
    "logical pixels",
    "def settings():\n    py5.size(160, 90)",
    "sketch_settings",
    "Legacy Python Mode is a separate host.",
  ],
  [
    "py5-seed",
    "py5",
    "random_seed",
    "random_seed(seed)",
    "seed py5 random state",
    "whole number seed",
    "py5.random_seed(17)",
    "sketch_random_seed",
    "NumPy generator state is separate.",
  ],
  [
    "py5-loop",
    "py5",
    "no_loop",
    "no_loop()",
    "stop repeated draw callbacks",
    "redraw is explicit",
    "py5.no_loop()",
    "sketch_no_loop",
    "Stopping draw does not imply permanently disabling input events.",
  ],
  [
    "numpy-dtype",
    "numpy",
    "asarray",
    "asarray(a, dtype=...)",
    "convert array representation",
    "explicit dtype",
    "vertices = np.asarray(points, dtype=np.float32)",
    "reference/generated/numpy.asarray.html",
    "An implicit float64 array does not match an f32 GPU layout.",
  ],
  [
    "numpy-seed",
    "numpy",
    "default_rng",
    "default_rng(seed)",
    "initialize a generator",
    "one owned generator per stream",
    "rng = np.random.default_rng(17)",
    "reference/random/generator.html",
    "This stream is not a p5.js randomSeed equivalent.",
  ],
  [
    "rust-bytes",
    "wgpu-native",
    "write_buffer",
    "Queue::write_buffer(buffer, offset, data)",
    "upload before submission",
    "byte offset and bytes",
    "queue.write_buffer(&uniforms, 0, bytes);",
    "Queue",
    "A uniform slot cannot be declared by a Rust array element index.",
  ],
  [
    "cpp-update",
    "openframeworks",
    "update",
    "void ofApp::update()",
    "simulation callback",
    "fixed logical tick belongs to the project",
    "void ofApp::update() { step(); }",
    "application/ofBaseApp/",
    "A draw-call count is not a fixed-time simulation clock.",
  ],
  [
    "cpp-shutdown",
    "openframeworks",
    "exit",
    "void ofApp::exit()",
    "release project resources",
    "host lifecycle",
    "void ofApp::exit() { mesh.clear(); }",
    "application/ofBaseApp/",
    "Application cleanup is distinct from clearing every rendered frame.",
  ],
  [
    "glsl-frag",
    "glsl-es",
    "gl_FragCoord",
    "in vec4 gl_FragCoord",
    "fragment built-in",
    "window-space origin lower left by default",
    "vec2 uv = gl_FragCoord.xy / resolution;",
    "gl_FragCoord",
    "WGSL fragment position is top-left oriented in a WebGPU render target.",
  ],
  [
    "glsl-float",
    "glsl-es",
    "uniform",
    "uniform vec4 controls;",
    "host-provided values",
    "default uniform locations",
    "uniform vec4 controls;",
    "uniform",
    "A default uniform is not a WGSL buffer binding.",
  ],
  [
    "wgsl-binding",
    "wgsl",
    "binding",
    "@group(n) @binding(m)",
    "associate declared resource",
    "host layout index and address space",
    "@group(0) @binding(0) var<uniform> controls: vec4f;",
    "attribute-binding",
    "GLSL ES 3.00 default uniforms have different host setup.",
  ],
  [
    "wgsl-vec3",
    "wgsl",
    "vec3f",
    "alias vec3f = vec3<f32>",
    "typed three-component vector",
    "16-byte alignment, 12-byte size",
    "struct Sample { a: vec3f, b: f32 };",
    "alignment-and-size",
    "Array stride is not 12 bytes for vec3f.",
  ],
  [
    "blender-world",
    "blender-python",
    "matrix_world",
    "Object.matrix_world",
    "object-to-world transform",
    "right-handed, Z up",
    "world = obj.matrix_world @ local",
    "bpy.types.Object.html#bpy.types.Object.matrix_world",
    "The mesh's local vertex positions do not include object scale.",
  ],
  [
    "blender-mesh",
    "blender-python",
    "from_pydata",
    "Mesh.from_pydata(vertices, edges, faces)",
    "create editable mesh data",
    "local-space coordinates",
    "mesh.from_pydata(vertices, [], faces)",
    "bpy.types.Mesh.html#bpy.types.Mesh.from_pydata",
    "Adding a Blender object and linking it are separate operations.",
  ],
  [
    "geometry-group-input",
    "geometry-nodes",
    "new_socket",
    "NodeTreeInterface.new_socket(name, in_out='INPUT', socket_type='NodeSocketFloat')",
    "declare editable modifier input",
    "interface socket identifier; artist-facing name can change",
    "socket = tree.interface.new_socket(name='Spacing', in_out='INPUT', socket_type='NodeSocketFloat')",
    "bpy.types.NodeTreeInterface.html#bpy.types.NodeTreeInterface.new_socket",
    "Blender 4.3 defines group inputs on the interface. A per-node socket or the older tree.inputs API is a different object.",
  ],
  [
    "vex-position",
    "vex",
    "P",
    "@P",
    "write a Point Wrangle attribute",
    "point-local position",
    "@P.y += 0.1;",
    "snippets",
    "This is not a DCC scene, renderer or parameter host.",
  ],
  [
    "faust-clock",
    "faust",
    "ma.SR",
    "ma.SR",
    "audio sample rate",
    "samples per second",
    'import("stdfaust.lib");\nsample_rate = ma.SR;',
    "maths",
    "Audio sample time does not equal a render frame index.",
  ],
];

function notes(profile: TargetProfile) {
  switch (profile.language) {
    case "glsl":
    case "wgsl":
      return {
        color: "normalized components; host declares the transfer function",
        precision: "qualifier or explicit host feature limits",
        seed: "explicit host-provided seed only",
      };
    case "python":
      return {
        color: "API-specific; pin the conversion",
        precision: "Python values may convert at API boundaries",
        seed: "pin the implementation and seed outside draw",
      };
    default:
      return {
        color: "declared renderer convention",
        precision: "profile and stage specific",
        seed: "independent named streams for replay",
      };
  }
}

export const API_RECORDS: readonly ApiRecord[] = ENTRIES.map(
  ([id, profileId, symbol, signature, lifecycle, basis, example, locator, distinction]) => {
    const profile = profileById.get(profileId);
    if (!profile) throw new Error("api_profile_missing");
    const release = API_SOURCE_PINS[id];
    return {
      version: 1,
      id,
      profile: profileId,
      profileVersion: profile.version,
      symbol,
      signature,
      lifecycle,
      effect: lifecycle,
      scope: profile.dialect,
      units: basis,
      coordinates: basis,
      ...notes(profile),
      allowedUse: "reference",
      source: {
        url: profile.source,
        revision: profile.version,
        locator,
        ...(release === undefined ? {} : { release }),
      },
      example,
      diagnostic: `Check ${basis} and the ${profile.dialect} lifecycle.`,
      contrast: distinction,
    };
  },
);

export const recordDigest = (record: ApiRecord) =>
  structuredDigest("creative-api/v1/record", record);

export function retrieveApis(
  query: {
    readonly profile: string;
    readonly version: string;
    readonly symbol: string;
    readonly signature?: string;
  },
  review: readonly Review[],
  records: readonly ApiRecord[] = API_RECORDS,
) {
  if (!/^[\w.]{1,80}$/u.test(query.symbol)) throw new Error("invalid_api_query");
  const valid = records.filter((record) => {
    if (
      (record.version as unknown) !== 1 ||
      (record.allowedUse as unknown) !== "reference" ||
      record.profile !== query.profile ||
      record.profileVersion !== query.version ||
      record.symbol !== query.symbol ||
      (query.signature !== undefined && record.signature !== query.signature)
    )
      return false;
    const digest = recordDigest(record);
    const decisions = review.filter(
      (item) => item.recordDigest === digest && item.sourceRevision === record.source.revision,
    );
    return (
      decisions.some(({ disposition }) => disposition === "approved") &&
      !decisions.some(({ disposition }) => disposition === "withdrawn")
    );
  });
  const [record] = valid;
  return valid.length === 1 && record !== undefined
    ? { status: "reference" as const, record }
    : {
        status: "withheld" as const,
        reason: valid.length > 1 ? "ambiguous_overload" : "no_current_review",
      };
}

export const API_TASKS = {
  "draw-lifecycle": [
    "p5-setup",
    "java-settings",
    "py5-settings",
    "py5-loop",
    "cpp-update",
    "cpp-shutdown",
  ],
  "frame-and-sample-clock": ["java-clock", "faust-clock"],
  "coordinate-transform": [
    "p5-rotate",
    "canvas-reset",
    "canvas-arc",
    "svg-viewbox",
    "svg-transform",
    "three-world",
    "java-matrix",
    "glsl-frag",
    "blender-world",
    "vex-position",
  ],
  "replay-seed": ["p5-seed", "py5-seed", "numpy-seed"],
  "colour-and-alpha": ["p5-color", "canvas-alpha", "three-color"],
  "render-size-and-readback": ["p5-dpi", "canvas-pixels", "java-ellipse"],
  "gpu-binding-and-lifetime": [
    "three-dispose",
    "numpy-dtype",
    "rust-bytes",
    "glsl-float",
    "wgsl-binding",
    "wgsl-vec3",
  ],
  "editable-mesh": ["blender-mesh", "geometry-group-input"],
} as const;

export function retrieveTaskApis(
  query: {
    readonly task: keyof typeof API_TASKS;
    readonly profile: string;
    readonly version: string;
  },
  review: readonly Review[],
  records: readonly ApiRecord[] = API_RECORDS,
) {
  if (!Object.hasOwn(API_TASKS, query.task)) throw new Error("unknown_api_task");
  const ids = new Set<string>(API_TASKS[query.task]);
  const matches = [];
  for (const card of records) {
    if (
      !ids.has(card.id) ||
      card.profile !== query.profile ||
      card.profileVersion !== query.version
    )
      continue;
    const candidate = retrieveApis(
      {
        profile: query.profile,
        version: query.version,
        symbol: card.symbol,
        signature: card.signature,
      },
      review,
      records,
    );
    if (candidate.status === "reference") matches.push(candidate.record);
  }
  return {
    version: 1 as const,
    records: matches,
    status: matches.length > 0 ? ("reference" as const) : ("withheld" as const),
  };
}

const PROFILE_GRAMMAR: Readonly<Partial<Record<string, Grammar>>> = {
  processing: "pde",
  openframeworks: "cpp",
  faust: "faust",
  "glsl-es": "glsl",
  wgsl: "wgsl",
};

/** Attach reviewed API references to exact call sites in a frozen original fixture. */
export function retrieveFixtureApis(
  query: {
    readonly profile: string;
    readonly version: string;
    readonly grammar: Grammar;
    readonly digest: string;
    readonly source: string;
  },
  review: readonly Review[],
) {
  const index = indexFixture(query.source, query.grammar);
  const dialect = Object.hasOwn(PROFILE_GRAMMAR, query.profile)
    ? PROFILE_GRAMMAR[query.profile]
    : undefined;
  if (index.digest !== query.digest)
    return { status: "withheld" as const, reason: "fixture_changed", records: [] };
  if (index.status !== "indexed")
    return { status: "withheld" as const, reason: "incomplete_index", records: [] };
  if (
    !dialect ||
    (query.grammar !== dialect && query.grammar !== "mixed") ||
    (query.grammar === "mixed" && dialect !== "wgsl" && dialect !== "glsl")
  )
    return { status: "withheld" as const, reason: "dialect_mismatch", records: [] };
  const records = index.sites.flatMap(({ kind, dialect: siteDialect, symbol, line }) => {
    if (siteDialect !== dialect || kind !== "call") return [];
    const result = retrieveApis({ profile: query.profile, version: query.version, symbol }, review);
    return result.status === "reference"
      ? [{ citation: { source: index.digest, line, dialect }, record: result.record }]
      : [];
  });
  return records.length === 0
    ? { status: "withheld" as const, reason: "no_current_reference", records }
    : { status: "reference" as const, records };
}
