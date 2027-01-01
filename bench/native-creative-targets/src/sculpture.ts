import { decodeGlb, encodeGlb } from "../../procedural-3d/src/gltf.ts";
import { instanceField } from "../../procedural-3d/src/mesh.ts";

/** One common scene payload for the native SDK adapters, with an independent byte readback. */
export function sculptureFixture(seed: number, count: number) {
  const reference = instanceField(count, seed, 0.4);
  const archive = encodeGlb(reference, true);
  const observed = decodeGlb(archive.bytes);
  const instances = observed.instances.map(({ id, offset, mesh }, i) => {
    const expected = reference[i];
    if (
      !expected ||
      expected.id !== id ||
      !offset.every((value, axis) => value === expected.offset[axis]) ||
      mesh.indices.length !== expected.mesh.indices.length
    )
      throw new Error("sculpture_readback_differs");
    return { id, translation: offset };
  });
  return {
    artifact: archive.bytes,
    digest: archive.digest,
    meshCount: archive.meshCount,
    instances,
    evidence: { interchange: "verified" as const, nativeHost: "unqualified" as const },
  };
}
