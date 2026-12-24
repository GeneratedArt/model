import { createRequire } from "node:module";
import { type DecodedPng, decodePng } from "./png.ts";
import type { PerformanceSample } from "./performance.ts";

export const BROWSERS = ["chromium", "firefox", "webkit"] as const;
export type BrowserName = (typeof BROWSERS)[number];

export type Cell =
  | {
      browser: BrowserName;
      status: "measured";
      version: string;
      graphics: PerformanceSample["graphics"];
      captures: Record<string, DecodedPng[]>;
      performance: PerformanceSample;
    }
  | { browser: BrowserName; status: "unsupported"; reason: string };

interface Page {
  setContent(html: string): Promise<void>;
  evaluate<T>(expression: string): Promise<T>;
  screenshot(options: { type: "png"; omitBackground: boolean }): Promise<Uint8Array>;
  route(url: string, handler: (route: { abort(): Promise<void> }) => Promise<void>): Promise<void>;
  close(): Promise<void>;
}
interface Browser {
  version(): string;
  newPage(options: object): Promise<Page>;
  close(): Promise<void>;
}
type Launcher = Record<BrowserName, { launch(): Promise<Browser> }>;

const canvas = (body: string) =>
  `<!doctype html><style>body{margin:0}canvas{display:block}</style><canvas id="c" width="96" height="96"></canvas><script>const g=document.getElementById("c").getContext("2d");${body}</script>`;

/** Identical inputs for every browser. Synthetic, with no fonts, network, clock or randomness. */
export const PAGES: Record<string, string> = {
  "solid-shapes": canvas(
    'g.fillStyle="#1d3557";g.fillRect(0,0,96,96);g.fillStyle="#e63946";g.fillRect(16,16,32,48);g.fillStyle="#f1faee";g.fillRect(56,40,24,24);',
  ),
  "gradient-and-curves": canvas(
    'const l=g.createLinearGradient(0,0,96,96);l.addColorStop(0,"#ffb703");l.addColorStop(1,"#023047");g.fillStyle=l;g.fillRect(0,0,96,96);g.lineWidth=3;g.strokeStyle="#fff";g.beginPath();g.arc(48,48,30,0,5);g.stroke();',
  ),
  "alpha-overlap": canvas(
    'g.fillStyle="rgba(255,0,0,.5)";g.fillRect(8,8,56,56);g.fillStyle="rgba(0,0,255,.5)";g.fillRect(32,32,56,56);',
  ),
};

const PROBE = `(() => { const gl = document.createElement("canvas").getContext("webgl"); if (!gl) return ""; const x = gl.getExtension("WEBGL_debug_renderer_info"); return x ? String(gl.getParameter(x.UNMASKED_RENDERER_WEBGL)) : ""; })()`;
const FRAMES = `new Promise((resolve) => { const times = []; let last = performance.now(); const tick = (now) => { times.push(Math.max(0, now - last)); last = now; if (times.length < 40) requestAnimationFrame(tick); else resolve(times.slice(1)); }; requestAnimationFrame(tick); })`;

/** Only recognised names count. Anything else stays unknown. */
export function classifyRenderer(name: string): PerformanceSample["graphics"] {
  if (/swiftshader|llvmpipe|software|basic render/i.test(name)) return "software";
  return /nvidia|geforce|radeon|\bamd\b|intel|apple m\d|adreno|mali/i.test(name)
    ? "hardware"
    : "unknown";
}

/** Captures every page `repeats` times in fresh pages. A browser that is absent is unsupported. */
export async function measureBrowser(browser: BrowserName, repeats: number): Promise<Cell> {
  const unsupported = (reason: string): Cell => ({ browser, status: "unsupported", reason });
  let launcher: Launcher;
  try {
    launcher = createRequire(import.meta.url)("playwright") as Launcher;
  } catch {
    return unsupported("playwright_not_installed");
  }
  let instance: Browser;
  try {
    instance = await launcher[browser].launch();
  } catch {
    return unsupported("browser_not_installed");
  }
  try {
    const open = async (html: string) => {
      const page = await instance.newPage({
        viewport: { width: 96, height: 96 },
        deviceScaleFactor: 1,
      });
      await page.route("**/*", (route) => route.abort());
      await page.setContent(html);
      return page;
    };
    const captures: Record<string, DecodedPng[]> = {};
    for (const [name, html] of Object.entries(PAGES)) {
      const shots: DecodedPng[] = [];
      for (let i = 0; i < repeats; i++) {
        const page = await open(html);
        shots.push(decodePng(await page.screenshot({ type: "png", omitBackground: true })));
        await page.close();
      }
      captures[name] = shots;
    }
    const started = performance.now();
    const page = await open(PAGES["gradient-and-curves"] ?? "");
    const startupMs = performance.now() - started;
    const graphics = classifyRenderer(await page.evaluate<string>(PROBE));
    const frameMs = await page.evaluate<number[]>(FRAMES);
    await page.close();
    return {
      browser,
      status: "measured",
      version: instance.version(),
      graphics,
      captures,
      // The browser exposes neither value to this harness.
      performance: { startupMs, frameMs, cpuMs: null, gpuMemoryBytes: null, graphics },
    };
  } finally {
    await instance.close();
  }
}
