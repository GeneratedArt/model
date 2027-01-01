import { isPlainObject, sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  checkMaterial,
  inspectMesh,
  type Instance,
  type Material,
  type Mesh,
  type Tangent,
} from "./mesh.ts";
import { type Vec2, type Vec3 } from "./vector.ts";
import { inspectBaseTexture, type BaseTexture } from "./texture.ts";

const CAP = 32 * 1024 * 1024,
  MAGIC = 0x46546c67,
  JSON_TAG = 0x4e4f534a,
  BIN_TAG = 0x004e4942;
const id = /^[a-z][a-z0-9-]{0,47}$/u;
type JsonObject = Record<string, unknown>;
function object(value: unknown, keys: string): JsonObject {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== keys.split(" ").length ||
    !keys.split(" ").every((k) => Object.hasOwn(value, k))
  )
    throw new Error("unsupported_gltf_record");
  return value;
}
function list(value: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max)
    throw new Error("gltf_count_budget");
  return value;
}
function whole(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error("gltf_integer_range");
  return value;
}
function reals(value: unknown, count: number): number[] {
  return list(value, count, count).map((part) => {
    if (typeof part !== "number" || !Number.isFinite(part) || Math.abs(part) > 1000)
      throw new Error("invalid_gltf_number");
    return part;
  });
}
function vec3(value: unknown): Vec3 {
  const [x = 0, y = 0, z = 0] = reals(value, 3);
  return [x, y, z];
}
const align4 = (bytes: number) => Math.ceil(bytes / 4) * 4;

export function encodeGlb(instances: readonly Instance[], sourceHistory: boolean) {
  if (
    instances.length < 1 ||
    instances.length > 128 ||
    new Set(instances.map((part) => part.id)).size !== instances.length
  )
    throw new Error("gltf_node_budget");
  const bin: Buffer[] = [],
    bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[] = [],
    accessors: object[] = [],
    meshes: object[] = [],
    materials: object[] = [],
    images: object[] = [],
    textures: object[] = [];
  const textureIds = new Map<string, number>();
  const idByMaterial = new Map<string, number>(),
    idByMesh = new Map<Mesh, Map<number, number>>();
  let length = 0;
  function embeddedPng(png: Uint8Array): number {
    const digest = sha256(png);
    const seen = textureIds.get(digest);
    if (seen !== undefined) return seen;
    if (length + align4(png.length) > CAP) throw new Error("gltf_byte_budget");
    const view = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: png.length });
    bin.push(Buffer.from(png), Buffer.alloc(align4(png.length) - png.length));
    length += align4(png.length);
    const index = textures.length;
    textures.push({ source: images.length });
    images.push({ bufferView: view, mimeType: "image/png" });
    textureIds.set(digest, index);
    return index;
  }
  function channel(
    values: number[],
    width: number,
    type: string,
    target: number,
    range?: { lo: Vec3; hi: Vec3 },
  ) {
    const bytes = values.length * 4;
    if (length + bytes > CAP) throw new Error("gltf_byte_budget");
    const buffer = Buffer.alloc(bytes);
    for (const [i, n] of values.entries()) {
      if (target === 34963) buffer.writeUInt32LE(n, 4 * i);
      else buffer.writeFloatLE(n, 4 * i);
    }
    const view = bufferViews.length,
      index = accessors.length;
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes, target });
    accessors.push({
      bufferView: view,
      componentType: target === 34963 ? 5125 : 5126,
      count: values.length / width,
      type,
      ...(range ? { min: range.lo.map(Math.fround), max: range.hi.map(Math.fround) } : {}),
    });
    bin.push(buffer);
    length += bytes;
    return index;
  }
  const nodes = instances.map((part) => {
    if (
      !id.test(part.id) ||
      (part.offset.length as number) !== 3 ||
      part.offset.some((v) => !Number.isFinite(v) || Math.abs(v) > 1000) ||
      (part.yaw !== undefined && (!Number.isFinite(part.yaw) || Math.abs(part.yaw) > 2 * Math.PI))
    )
      throw new Error("invalid_gltf_node");
    checkMaterial(part.material);
    const paint = part.material;
    const { baseTexture, ...factors } = paint;
    const materialKey = structuredDigest("procedural-3d/v1/material", {
      ...factors,
      ...(baseTexture ? { texture: sha256(baseTexture.png) } : {}),
    });
    let material = idByMaterial.get(materialKey);
    if (material === undefined) {
      material = materials.length;
      materials.push({
        pbrMetallicRoughness: {
          baseColorFactor: paint.rgba,
          metallicFactor: paint.metallic,
          roughnessFactor: paint.roughness,
          ...(baseTexture ? { baseColorTexture: { index: embeddedPng(baseTexture.png) } } : {}),
        },
        alphaMode: paint.rgba[3] < 1 ? "BLEND" : "OPAQUE",
      });
      idByMaterial.set(materialKey, material);
    }
    const byPaint = idByMesh.get(part.mesh) ?? new Map<number, number>();
    let mesh = byPaint.get(material);
    if (mesh === undefined) {
      const metric = inspectMesh(part.mesh);
      const attributes = {
        POSITION: channel(part.mesh.positions.flat(), 3, "VEC3", 34962, metric.bounds),
        NORMAL: channel(part.mesh.normals.flat(), 3, "VEC3", 34962),
        TEXCOORD_0: channel(part.mesh.uv.flat(), 2, "VEC2", 34962),
        ...(part.mesh.tangents
          ? { TANGENT: channel(part.mesh.tangents.flat(), 4, "VEC4", 34962) }
          : {}),
      };
      const indices = channel([...part.mesh.indices], 1, "SCALAR", 34963);
      mesh = meshes.length;
      meshes.push({ primitives: [{ attributes, indices, material, mode: 4 }] });
      byPaint.set(material, mesh);
      idByMesh.set(part.mesh, byPaint);
    }
    return {
      name: part.id,
      mesh,
      translation: part.offset,
      ...(part.yaw ? { rotation: [0, Math.sin(part.yaw / 2), 0, Math.cos(part.yaw / 2)] } : {}),
      extras: { semanticId: part.id, units: "metres" },
    };
  });
  const doc = {
    asset: { version: "2.0", generator: "GeneratedArt procedural fixtures v1" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials,
    buffers: [{ byteLength: length }],
    bufferViews,
    accessors,
    ...(images.length > 0 ? { images, textures } : {}),
  };
  const json = Buffer.from(JSON.stringify(doc), "utf8");
  if (json.length > 1_048_576) throw new Error("gltf_byte_budget");
  const header = Buffer.alloc(20, 0);
  header.writeUInt32LE(MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + align4(json.length) + length, 8);
  header.writeUInt32LE(align4(json.length), 12);
  header.writeUInt32LE(JSON_TAG, 16);
  const bytesHeader = Buffer.alloc(8);
  bytesHeader.writeUInt32LE(length, 0);
  bytesHeader.writeUInt32LE(BIN_TAG, 4);
  const bytes = Buffer.concat([
    header,
    json,
    Buffer.alloc(align4(json.length) - json.length, 0x20),
    bytesHeader,
    ...bin,
  ]);
  if (bytes.length > CAP) throw new Error("gltf_byte_budget");
  return {
    bytes,
    digest: sha256(bytes),
    drawCalls: nodes.length,
    meshCount: meshes.length,
    binaryBytes: length,
    textureCount: textures.length,
    losses: sourceHistory
      ? ["procedural_history_baked", "camera_and_lighting_kept_in_source"]
      : ["camera_and_lighting_kept_in_source"],
  };
}

export function decodeGlb(bytes: Uint8Array) {
  if (bytes.length < 28 || bytes.length > CAP) throw new Error("gltf_byte_budget");
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    file.readUInt32LE(0) !== MAGIC ||
    file.readUInt32LE(4) !== 2 ||
    file.readUInt32LE(8) !== file.length ||
    file.readUInt32LE(16) !== JSON_TAG
  )
    throw new Error("invalid_glb_header");
  const size = file.readUInt32LE(12),
    at = 20 + size;
  if (
    size > 1_048_576 ||
    size % 4 !== 0 ||
    at + 8 > file.length ||
    file.readUInt32LE(at + 4) !== BIN_TAG ||
    file.readUInt32LE(at) !== file.length - at - 8
  )
    throw new Error("invalid_glb_chunks");
  const embedded = file.subarray(at + 8);
  const json: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(file.subarray(20, at)),
  );
  if (
    isPlainObject(json) &&
    (Object.hasOwn(json, "extensionsRequired") || Object.hasOwn(json, "extensionsUsed"))
  )
    throw new Error("unsupported_gltf_extension");
  const hasImages = isPlainObject(json) && Object.hasOwn(json, "images");
  const doc = object(
    json,
    "asset scene scenes nodes meshes materials buffers bufferViews accessors" +
      (hasImages ? " images textures" : ""),
  );
  const library = object(doc["asset"], "version generator");
  if (library["version"] !== "2.0" || doc["scene"] !== 0) throw new Error("invalid_gltf_version");
  const [buffer] = list(doc["buffers"], 1, 1);
  if (isPlainObject(buffer) && Object.hasOwn(buffer, "uri"))
    throw new Error("external_gltf_buffer");
  if (object(buffer, "byteLength")["byteLength"] !== embedded.length)
    throw new Error("gltf_buffer_size");
  const views = list(doc["bufferViews"], 4, 768).map((item) => {
    const target = isPlainObject(item) && Object.hasOwn(item, "target");
    const view = object(item, "buffer byteOffset byteLength" + (target ? " target" : ""));
    const offset = whole(view["byteOffset"], 0, embedded.length),
      length = whole(view["byteLength"], 4, embedded.length);
    if (
      view["buffer"] !== 0 ||
      offset % 4 !== 0 ||
      (target && length % 4 !== 0) ||
      offset + length > embedded.length
    )
      throw new Error("gltf_buffer_range");
    return { offset, length, target: view["target"] };
  });
  let prior = 0;
  for (const view of views) {
    if (view.offset !== prior) throw new Error("gltf_buffer_overlap_or_gap");
    const end = prior + view.length;
    prior = align4(end);
    if (embedded.subarray(end, prior).some((byte) => byte !== 0))
      throw new Error("invalid_gltf_padding");
  }
  if (prior !== embedded.length) throw new Error("gltf_buffer_range");
  const attachments = new Set<number>();
  const images = hasImages
    ? list(doc["images"], 1, 128).map((item): BaseTexture => {
        if (isPlainObject(item) && Object.hasOwn(item, "uri"))
          throw new Error("external_gltf_image");
        const image = object(item, "bufferView mimeType");
        const index = whole(image["bufferView"], 0, views.length - 1);
        const view = views[index];
        if (
          !view ||
          view.target !== undefined ||
          image["mimeType"] !== "image/png" ||
          attachments.has(index)
        )
          throw new Error("unsupported_gltf_image");
        attachments.add(index);
        const png = embedded.subarray(view.offset, view.offset + view.length);
        const texture: BaseTexture = { png, colorSpace: "srgb" };
        inspectBaseTexture(texture);
        return { ...texture, png: new Uint8Array(png) };
      })
    : [];
  const textures = hasImages
    ? list(doc["textures"], images.length, images.length).map((item, index) => {
        const record = object(item, "source");
        if (record["source"] !== index) throw new Error("unsupported_gltf_texture");
        const image = images[index];
        if (image === undefined) throw new Error("unsupported_gltf_texture");
        return image;
      })
    : [];
  const usedTextures = new Set<number>();
  const fields = list(doc["accessors"], 4, 640);
  const references = new Set<number>();
  function extract(index: unknown, width: number, indices: boolean, position = false) {
    const attr = object(
      fields[whole(index, 0, fields.length - 1)],
      position
        ? "bufferView componentType count type min max"
        : "bufferView componentType count type",
    );
    const k = whole(attr["bufferView"], 0, views.length - 1),
      view = views[k];
    const count = whole(attr["count"], indices ? 3 : 1, indices ? 120_000 : 20_000);
    if (
      !view ||
      references.has(k) ||
      view.target !== (indices ? 34963 : 34962) ||
      view.length !== count * width * 4 ||
      attr["type"] !==
        (indices ? "SCALAR" : width === 2 ? "VEC2" : width === 4 ? "VEC4" : "VEC3") ||
      attr["componentType"] !== (indices ? 5125 : 5126)
    )
      throw new Error("invalid_gltf_accessor");
    references.add(k);
    const read = indices
      ? embedded.readUInt32LE.bind(embedded)
      : embedded.readFloatLE.bind(embedded);
    const out = Array.from({ length: count }, (_, i) =>
      Array.from({ length: width }, (_, j) => read(view.offset + (i * width + j) * 4)),
    );
    if (position) {
      const low = vec3(attr["min"]),
        high = vec3(attr["max"]);
      for (const axis of [0, 1, 2] as const) {
        const axisValues = out.map((value) => value[axis] ?? NaN);
        if (Math.min(...axisValues) !== low[axis] || Math.max(...axisValues) !== high[axis])
          throw new Error("gltf_bounds_mismatch");
      }
    }
    return out;
  }
  const materials = list(doc["materials"], 1, 128).map((item): Material => {
    const m = object(item, "pbrMetallicRoughness alphaMode"),
      raw = m["pbrMetallicRoughness"];
    const textured = isPlainObject(raw) && Object.hasOwn(raw, "baseColorTexture");
    const p = object(
      raw,
      "baseColorFactor metallicFactor roughnessFactor" + (textured ? " baseColorTexture" : ""),
    );
    let baseTexture: BaseTexture | undefined;
    if (textured) {
      const index = whole(object(p["baseColorTexture"], "index")["index"], 0, textures.length - 1);
      usedTextures.add(index);
      baseTexture = textures[index];
    }
    const [r = 0, g = 0, b = 0, a = 1] = reals(p["baseColorFactor"], 4);
    const rough = p["roughnessFactor"],
      metal = p["metallicFactor"];
    if (
      typeof rough !== "number" ||
      typeof metal !== "number" ||
      m["alphaMode"] !== (a < 1 ? "BLEND" : "OPAQUE")
    )
      throw new Error("material_transfer_or_range");
    const material: Material = {
      rgba: [r, g, b, a],
      roughness: rough,
      metallic: metal,
      colorSpace: "linear-srgb",
      ...(baseTexture ? { baseTexture } : {}),
    };
    checkMaterial(material);
    return material;
  });
  const meshes = list(doc["meshes"], 1, 128).map((record) => {
    const [entry] = list(object(record, "primitives")["primitives"], 1, 1);
    const p = object(entry, "attributes indices material mode");
    const raw = p["attributes"];
    const hasTangents = isPlainObject(raw) && Object.hasOwn(raw, "TANGENT");
    const a = object(raw, "POSITION NORMAL TEXCOORD_0" + (hasTangents ? " TANGENT" : ""));
    const material = materials[whole(p["material"], 0, materials.length - 1)];
    if (p["mode"] !== 4 || !material) throw new Error("invalid_gltf_primitive");
    const mesh: Mesh = {
      positions: extract(a["POSITION"], 3, false, true).map(vec3),
      normals: extract(a["NORMAL"], 3, false).map(vec3),
      uv: extract(a["TEXCOORD_0"], 2, false).map(([u = 0, v = 0]): Vec2 => [u, v]),
      indices: extract(p["indices"], 1, true).flat(),
      ...(hasTangents
        ? {
            tangents: extract(a["TANGENT"], 4, false).map(
              ([x = 0, y = 0, z = 0, w = 0]): Tangent => [x, y, z, w],
            ),
          }
        : {}),
    };
    inspectMesh(mesh);
    return { mesh, material };
  });
  if (
    references.size + attachments.size !== views.length ||
    references.size !== fields.length ||
    usedTextures.size !== textures.length
  )
    throw new Error("unexpected_gltf_buffer");
  const [scene] = list(doc["scenes"], 1, 1);
  const nodes = list(doc["nodes"], 1, 128);
  const order = list(object(scene, "nodes")["nodes"], nodes.length, nodes.length);
  if (order.some((value, i) => value !== i)) throw new Error("invalid_gltf_scene_order");
  const identities = new Set<string>();
  const instances = nodes.map((node): Instance => {
    const turned = isPlainObject(node) && Object.hasOwn(node, "rotation");
    const n = object(node, "name mesh translation extras" + (turned ? " rotation" : "")),
      e = object(n["extras"], "semanticId units");
    const name = n["name"],
      asset = meshes[whole(n["mesh"], 0, meshes.length - 1)];
    if (
      typeof name !== "string" ||
      !id.test(name) ||
      name !== e["semanticId"] ||
      e["units"] !== "metres" ||
      identities.has(name) ||
      asset === undefined
    )
      throw new Error("invalid_gltf_identity");
    identities.add(name);
    let yaw: number | undefined;
    if (turned) {
      const [x = 0, y = 0, z = 0, w = 0] = reals(n["rotation"], 4);
      if (x !== 0 || z !== 0 || Math.abs(Math.hypot(y, w) - 1) > 1e-8)
        throw new Error("unsupported_gltf_rotation");
      yaw = 2 * Math.atan2(y, w);
    }
    return {
      id: name,
      offset: vec3(n["translation"]),
      ...asset,
      ...(yaw === undefined ? {} : { yaw }),
    };
  });
  return { instances, digest: sha256(bytes), coordinates: "right-handed-y-up-metres" as const };
}
