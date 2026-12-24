// Records what the product's own seed code returns, by running it.
//   node bench/p5/reference/product-vectors.mjs <path to a GeneratedArt/website checkout> [--check]
// The checkout is read, never changed, and none of its source is copied here.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { URLSearchParams } from "node:url";
import { runInNewContext } from "node:vm";

const [checkout, flag] = process.argv.slice(2);
if (!checkout) throw new Error("give the path to a website checkout");
const PINNED = "363e142fb9f636478761e80d94e6dfe752e98159";
const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" });
const RENDERER = "workers/renderer/src/index.ts";
const SDK = "templates/art-template/src/ga-sdk.js";
const source = (path) => git("show", `${PINNED}:${path}`);

const template = /const SDK_TEMPLATE = \([^)]*\) => (`[\s\S]*?`)\.trim\(\);/.exec(
  source(RENDERER),
)?.[1];
if (!template) throw new Error("the renderer template has moved");
const renderScript = runInNewContext(`(hash, w, h) => ${template}`);
const strip = (html) => html.replace(/^\s*<script>|<\/script>\s*$/g, "");

function run(script, search) {
  const window = { location: { search }, dispatchEvent() {}, parent: { postMessage() {} } };
  const context = { window, self: window, URLSearchParams, CustomEvent: class {} };
  runInNewContext(script, context);
  return window.$ga;
}
const HASHES = [
  "0xdeadbeefcafebabefeedfacedeadbeefcafebabefeedfacedeadbeefcafebabe",
  "0xdeadbeef00000000000000000000000000000000000000000000000000000000",
  "0x0000000000000000000000000000000000000000000000000000000000000000",
  `0x${"f".repeat(64)}`,
  "0x80000000000000000000000000000000000000000000000000000000000000001".slice(0, 66),
  "0xDEADBEEFCAFEBABEFEEDFACEDEADBEEFCAFEBABEFEEDFACEDEADBEEFCAFEBABE",
  "0xab",
  "0x1234567",
  "0xpreview",
];
const take = (ga) => Array.from({ length: 6 }, () => ga.rand() * 2 ** 32);
const vectors = HASHES.map((hash) => ({
  hash,
  renderer: take(run(strip(renderScript(hash, 64, 64)), "")),
  sdk: take(run(source(SDK), `?hash=${hash}`)),
}));
const report = {
  repository: "GeneratedArt/website",
  revision: PINNED,
  blobs: Object.fromEntries(
    [RENDERER, SDK].map((p) => [p, git("rev-parse", `${PINNED}:${p}`).trim()]),
  ),
  note: "Values are rand() times 2^32. The renderer route rejects 0xpreview, so only the SDK can see it.",
  vectors,
};
const target = new URL("../fixtures/product-seed-vectors.json", import.meta.url);
const text = `${JSON.stringify(report, null, 2)}\n`;
if (flag === "--check") {
  if (readFileSync(target, "utf8") !== text)
    throw new Error("recorded vectors differ from the product");
} else writeFileSync(target, text);
