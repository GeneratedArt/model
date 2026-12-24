const KINDS = [
  "Buffer",
  "Framebuffer",
  "Program",
  "Query",
  "Renderbuffer",
  "Sampler",
  "Shader",
  "Texture",
  "TransformFeedback",
  "VertexArray",
] as const;
export type GlKind = (typeof KINDS)[number];
export type GlCensus = Record<GlKind, number>;

/**
 * Counts live WebGL2 objects by watching every create and delete call, so a library's own
 * bookkeeping is not taken on trust. Put it in `headScript`; read `__gl()` in the page.
 * `__gl.lost()` says whether a context was ever lost. Counts and pictures after that mean
 * nothing, because a lost context accepts every call and does none.
 */
export const GL_CENSUS_SCRIPT = `(() => {
  const live = {};
  const contexts = new Set();
  let losses = 0;
  const meet = (gl) => {
    if (contexts.has(gl)) return;
    contexts.add(gl);
    gl.canvas.addEventListener("webglcontextlost", () => losses++);
  };
  const proto = window.WebGL2RenderingContext && WebGL2RenderingContext.prototype;
  for (const kind of ${JSON.stringify(KINDS)}) {
    const objects = live[kind] = new Set();
    if (!proto) continue;
    const create = proto["create" + kind], remove = proto["delete" + kind];
    proto["create" + kind] = function (...a) { meet(this); const o = create.apply(this, a); if (o) objects.add(o); return o; };
    proto["delete" + kind] = function (o) { objects.delete(o); return remove.call(this, o); };
  }
  window.__gl = () => Object.fromEntries(Object.entries(live).map(([k, s]) => [k, s.size]));
  window.__gl.lost = () => losses > 0 || [...contexts].some((gl) => gl.isContextLost());
})();`;

/**
 * Kinds of object that rise above their level after the first `settle` readings, even if they
 * fall again later. A cache that fills once and stays full is not growth.
 */
export function sustainedGrowth(readings: readonly Record<string, number>[], settle = 2): string[] {
  const settled = readings.slice(settle);
  const [first] = settled;
  if (!first || settled.length < 2) {
    throw new RangeError("growth needs at least two settled readings");
  }
  return [...new Set(settled.flatMap((r) => Object.keys(r)))].filter((kind) =>
    settled.some((r) => (r[kind] ?? 0) > (first[kind] ?? 0)),
  );
}
