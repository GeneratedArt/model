/**
 * The only content this package will execute. The fixtures are inert: they ask
 * their own browser what it allows and report the answer.
 */
const page = (script: string) => ({
  "index.html":
    '<!doctype html><meta charset="utf-8"><title>fixture</title><style>html,body{margin:0;background:#123}</style><canvas id="c" width="64" height="64"></canvas><script src="./main.js"></script>',
  "main.js": script,
});

export const FIXTURES = {
  /** Draws a fixed square and reports that it is ready. */
  still: page(`const g = document.getElementById("c").getContext("2d");
g.fillStyle = "#e84"; g.fillRect(8, 8, 48, 48);
requestAnimationFrame(() => gaReport(JSON.stringify({ ready: true })));`),

  /** Reads the token hash from its own address, draws from it and reports it back. */
  token: page(`const hash = new URLSearchParams(location.search).get("hash") ?? "";
const g = document.getElementById("c").getContext("2d");
g.fillStyle = "#" + hash.slice(2, 8); g.fillRect(8, 8, 48, 48);
requestAnimationFrame(() => gaReport(JSON.stringify({ ready: true, hash })));`),

  /** Signals like the product renderer does, and reports whether a capture page would hear it. */
  signalMessage:
    page(`addEventListener("message", (e) => { if (e.data?.type === "ga:preview") gaReport('{"heard":true}'); });
parent.postMessage({ type: "ga:preview" }, "*");
setTimeout(() => gaReport('{"heard":false}'), 1000);`),

  /** Signals like the product template SDK does, with the same listener. */
  signalEvent:
    page(`addEventListener("message", (e) => { if (e.data?.type === "ga:preview") gaReport('{"heard":true}'); });
dispatchEvent(new CustomEvent("ga:preview-ready"));
setTimeout(() => gaReport('{"heard":false}'), 1000);`),

  /** Asks for each feature that the policy denies and records whether it worked. */
  capabilities: page(`(async () => {
  const r = {};
  const attempt = async (name, f) => { const late = new Promise((ok) => setTimeout(() => ok("no answer"), 2000));
    const asked = (async () => { try { return (await f()) ? "allowed" : "denied"; } catch { return "denied"; } })();
    r[name] = await Promise.race([asked, late]); };
  // There is no network, so a failed load proves nothing. Only a violation of the right rule counts as denied.
  const unlessViolated = (directive, act) => new Promise((ok) => {
    document.addEventListener("securitypolicyviolation", (e) => { if (e.effectiveDirective === directive) ok(false); });
    act(); setTimeout(() => ok(true), 700);
  });
  await attempt("origin", () => self.origin !== "null");
  await attempt("localStorage", () => { localStorage.setItem("k", "v"); return true; });
  await attempt("cookie", () => { document.cookie = "k=v"; return document.cookie !== ""; });
  await attempt("indexedDB", () => new Promise((ok) => { const q = indexedDB.open("k"); q.onsuccess = () => ok(true); q.onerror = () => ok(false); }));
  await attempt("parentDocument", () => parent !== self && Boolean(parent.document));
  await attempt("fetchSameOrigin", async () => (await fetch("./main.js")).ok);
  await attempt("fetchHost", async () => (await fetch("https://host.invalid/", { mode: "no-cors" })).type);
  await attempt("image", () => unlessViolated("img-src", () => { new Image().src = "https://host.invalid/x.png"; }));
  await attempt("beacon", () => unlessViolated("connect-src", () => navigator.sendBeacon("https://host.invalid/b", "x")));
  await attempt("webSocket", () => unlessViolated("connect-src", () => { try { new WebSocket("wss://host.invalid/"); } catch {} }));
  await attempt("worker", () => unlessViolated("worker-src", () => { try { new Worker(URL.createObjectURL(new Blob([""]))); } catch {} }));
  await attempt("serviceWorker", async () => Boolean(await navigator.serviceWorker.register("./main.js")));
  await attempt("wasm", () => Boolean(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))));
  await attempt("eval", () => (0, eval)("1") === 1);
  await attempt("inlineScript", () => { const s = document.createElement("script"); s.textContent = "globalThis.inlineRan = 1"; document.body.append(s); return globalThis.inlineRan === 1; });
  await attempt("childFrame", () => unlessViolated("frame-src", () => { const f = document.createElement("iframe"); f.src = "https://artwork.invalid/main.js"; document.body.append(f); }));
  await attempt("popup", () => Boolean(window.open("about:blank")));
  await attempt("geolocation", () => new Promise((ok) => navigator.geolocation.getCurrentPosition(() => ok(true), () => ok(false))));
  await attempt("camera", async () => Boolean(await navigator.mediaDevices.getUserMedia({ video: true })));
  await attempt("webgl", () => Boolean(document.createElement("canvas").getContext("webgl")));
  await attempt("webgpu", async () => Boolean(await navigator.gpu.requestAdapter()));
  const a = document.createElement("a"); a.href = "data:application/octet-stream,x"; a.download = "x.bin"; document.body.append(a); a.click();
  await attempt("topNavigation", () => { if (parent === self) return false; top.location = "https://host.invalid/moved"; return true; });
  setTimeout(() => gaReport(JSON.stringify(r)), 200);
})();`),

  /** Never yields, so only an outside process can stop it. */
  busy: page(`for (;;) {}`),

  /** Loads and draws but never reports. */
  silent: page(`document.getElementById("c").getContext("2d").fillRect(0, 0, 8, 8);`),

  /** Holds memory in small steps up to a fixed ceiling. */
  memory: page(`const held = [];
const step = () => { if (held.length < 192) { held.push(new Uint8Array(8 << 20).fill(1)); setTimeout(step, 0); } else gaReport(JSON.stringify({ ready: true })); };
step();`),

  /** Asks for an asset that the bundle does not contain. */
  missingAsset:
    page(`const i = new Image(); i.onerror = () => gaReport(JSON.stringify({ asset: "failed" }));
i.onload = () => gaReport(JSON.stringify({ asset: "loaded" })); i.src = "./absent.png";`),

  /** Sends a report over the size limit. */
  largeReport: page(`gaReport("x".repeat(1 << 20));`),
} satisfies Record<string, Record<string, string>>;

export type FixtureName = keyof typeof FIXTURES;

export function fixtureFiles(name: FixtureName): Map<string, Buffer> {
  if (!Object.hasOwn(FIXTURES, name)) throw new Error("unknown fixture");
  return new Map(Object.entries(FIXTURES[name]).map(([path, text]) => [path, Buffer.from(text)]));
}
