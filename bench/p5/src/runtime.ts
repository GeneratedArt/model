import { sha256 } from "@generatedart/contracts";

/**
 * A model of the `$ga` object the product's renderer puts at the start of <head>, written
 * for this bench. Only its behaviour is meant to match: same seed rule, same stream, same
 * fields. The tests compare it with vectors recorded from the product.
 */
const TEMPLATE = `(() => {
  const hash = __HASH__;
  let a = parseInt((hash.replace(/^0x/, "").slice(0, 8) || "0").padStart(8, "0"), 16) >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let previews = 0;
  window.$ga = { hash, width: __WIDTH__, height: __HEIGHT__, rand, features: {}, preview() { previews++; } };
  const received = [];
  for (const type of ["mousemove", "mousedown", "mouseup", "keydown", "keyup"])
    window.addEventListener(type, (e) => received.push(
      type.startsWith("key") ? { type, key: e.key, trusted: e.isTrusted }
                             : { type, x: e.clientX, y: e.clientY, trusted: e.isTrusted }), true);
  window.__bench = { received, previews: () => previews };
})();`;

export const RUNTIME = {
  name: "bench-p5-runtime",
  revision: "1",
  digest: sha256(TEMPLATE),
} as const;

export function runtimeScript(hash: string, width: number, height: number): string {
  // "<" is escaped so that no hash text can close the script element.
  const literal = JSON.stringify(hash).replaceAll("<", "\\u003c");
  return TEMPLATE.replace("__HASH__", () => literal)
    .replace("__WIDTH__", String(width))
    .replace("__HEIGHT__", String(height));
}
