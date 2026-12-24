// Runs the product's own starter template and renderer against synthetic input.
//   node bench/p5/reference/product-check.mjs <path to a GeneratedArt/website checkout>
// The checkout is read at the pinned commit and never changed. Nothing is deployed or fetched.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserLab } from "../../browser/src/index.ts";
import { p5Library } from "../src/index.ts";

const checkout = process.argv[2];
if (!checkout) throw new Error("give the path to a website checkout");
const REVISION = "363e142fb9f636478761e80d94e6dfe752e98159";
const show = (path) => execFileSync("git", ["-C", checkout, "show", `${REVISION}:${path}`]);
const HASH = `0x${"deadbeef".repeat(8)}`;

const starter = (edit = (code) => code) =>
  new Map([
    ["index.html", show("templates/art-template/index.html")],
    ["vendor/p5.min.js", p5Library("1.11.13")],
    ["src/ga-sdk.js", show("templates/art-template/src/ga-sdk.js")],
    ["src/sketch.js", Buffer.from(edit(show("templates/art-template/src/sketch.js").toString()))],
  ]);
const LISTEN = `window.__signals = [];
  addEventListener("ga:preview-ready", () => __signals.push("event ga:preview-ready"));
  addEventListener("message", (e) => __signals.push("message " + (e.data && e.data.type)));`;

const lab = await BrowserLab.launch();
if (!(lab instanceof BrowserLab)) {
  console.log(JSON.stringify(lab));
  process.exit(3);
}
async function look(files) {
  const page = await lab.open({
    files,
    query: `?hash=${HASH}&token=0&preview=1`,
    width: 256,
    height: 256,
    headScript: LISTEN,
  });
  try {
    const shot = await page.capture();
    const colors = new Set();
    for (let i = 0; i < shot.rgba.length; i += 4) colors.add(shot.rgba.slice(i, i + 4).join());
    return {
      errors: page.errors,
      distinctColors: colors.size,
      rasterDigest: shot.digest,
      signals: await page.page.evaluate("__signals"),
    };
  } finally {
    await page.close();
  }
}
const asShipped = [await look(starter()), await look(starter())];
const renamed = await look(
  starter((code) =>
    code
      .replaceAll("stroke", "ink")
      .replace("ink(ink)", "stroke(ink)")
      .replace("inkWeight", "strokeWeight"),
  ),
);
await lab.close();

// The renderer worker, imported as it is, with the network replaced by one synthetic page.
const folder = mkdtempSync(join(tmpdir(), "renderer-"));
const requests = [];
const realFetch = globalThis.fetch;
let renderer;
try {
  writeFileSync(join(folder, "index.ts"), show("workers/renderer/src/index.ts"));
  const worker = (await import(pathToFileURL(join(folder, "index.ts")).href)).default;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new globalThis.Response(
      '<html><head></head><script src="./src/sketch.js"></script></html>',
    );
  };
  const env = { IPFS_GATEWAY: "https://gateway.invalid", ENVIRONMENT: "test", ASSETS: null };
  const ask = async (path) => {
    const response = await worker.fetch(
      new globalThis.Request(`https://renderer.invalid${path}`),
      env,
    );
    return { status: response.status, csp: response.headers.get("content-security-policy") };
  };
  const page = await ask(`/render?cid=${"b".repeat(59)}&hash=${HASH}`);
  renderer = {
    page: page.status,
    baseUriNone: page.csp.includes("base-uri 'none'"),
    relativeAsset: (await ask("/src/sketch.js")).status,
    previewPlaceholderHash: (await ask(`/render?cid=${"b".repeat(59)}&hash=0xpreview`)).status,
  };
} finally {
  globalThis.fetch = realFetch;
  rmSync(folder, { recursive: true });
}

console.log(
  JSON.stringify(
    {
      repository: "GeneratedArt/website",
      revision: REVISION,
      browser: `chromium ${lab.version}`,
      p5: "1.11.13",
      starter: {
        asShipped,
        runsAgree: asShipped[0].rasterDigest === asShipped[1].rasterDigest,
        afterRenamingStroke: renamed,
      },
      renderer,
    },
    null,
    2,
  ),
);
