import { createHash } from "node:crypto";
import { GraphStore, graphDigest, type Snapshot } from "../src/index.ts";

const files = [
  ["py", "def paint(n):\n    return n + 4\n"],
  ["rs", "pub fn paint(n: i32) -> i32 { n + 4 }\n"],
  ["vert", "layout(location=0) in vec3 axis;\nvoid main() {}\n"],
  ["wgsl", "@group(0) @binding(1) var<uniform> camera: Camera;\n@vertex fn paint() {}\n"],
] as const;
function fixture(size: number, newer: boolean): Snapshot {
  const sources = Array.from({ length: size }, (_, i) => {
    const [ext, value] = files[i % files.length]!;
    const path = `creative/scene-${i}.${ext}`;
    const source = newer && i === 0 ? "// replacement\n" + value : value;
    const bytes = Buffer.from(source);
    return {
      path,
      blob: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      size: bytes.length,
      bytes,
    };
  });
  const byBlob = new Map(sources.map((source) => [source.blob, source.bytes]));
  return {
    revision: (newer ? "b" : "a").repeat(40),
    committedAt: "2026-03-01T00:00:00.000Z",
    entries: sources.map(({ path, blob, size }) => ({ path, blob, size })),
    read: (ids) => new Map(ids.map((id) => [id, byBlob.get(id)!])),
  };
}
for (const size of [100, 1000]) {
  const first = fixture(size, false);
  const next = fixture(size, true);
  const warm = new GraphStore(":memory:");
  const cold = new GraphStore(":memory:");
  try {
    let now = performance.now();
    const before = warm.index("bench", first);
    const coldMs = performance.now() - now;
    now = performance.now();
    const incremental = warm.index("bench", next);
    const incrementalMs = performance.now() - now;
    cold.index("bench", next);
    const converged =
      graphDigest(warm.graph("bench", next.revision)) ===
      graphDigest(cold.graph("bench", next.revision));
    if (!converged || incremental.reused !== size - 1) throw new Error("cache benchmark failed");
    console.log(
      JSON.stringify({
        size,
        synthetic: true,
        fixtureDigest: before.graphDigest,
        coldMs,
        incrementalMs,
        reused: incremental.reused,
        maxRssKiB: process.resourceUsage().maxRSS,
      }),
    );
  } finally {
    warm.close();
    cold.close();
  }
}
