import { createRequire } from "node:module";
import type { Environment } from "@generatedart/artwork-manifest";
import { rasterDigest } from "@generatedart/artwork-manifest";
import { installLab } from "./page-script.ts";
import { decodePng } from "./png.ts";
import type { Raster } from "./png.ts";

/** The parts of Playwright used here. It is found at run time and is not a dependency. */
interface Route {
  request(): {
    url(): string;
    isNavigationRequest(): boolean;
    /** Throws for a window that is only just opening. */
    frame(): Frame;
  };
  fulfill(response: {
    status: number;
    contentType: string;
    body: Buffer;
    headers: Record<string, string>;
  }): Promise<void>;
  abort(reason: string): Promise<void>;
}
interface Frame {
  url(): string;
  parentFrame(): Frame | null;
}
export interface Page {
  goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<unknown>;
  evaluate<T>(script: string): Promise<T>;
  evaluate<T, A>(run: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
  exposeBinding(
    name: string,
    run: (source: unknown, kind: string, what: string) => void,
  ): Promise<void>;
  addInitScript<A>(run: (arg: A) => void, arg: A): Promise<void>;
  screenshot(options: {
    type: "png";
    omitBackground: boolean;
    animations: "allow";
    timeout: number;
  }): Promise<Buffer>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  close(): Promise<void>;
  on(event: "framenavigated", run: (frame: Frame) => void): void;
  on(event: "pageerror", run: (error: Error) => void): void;
  on(event: "console", run: (message: { type(): string; text(): string }) => void): void;
  mouse: {
    move(x: number, y: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  };
  keyboard: { down(key: string): Promise<void>; up(key: string): Promise<void> };
}
interface Context {
  newPage(): Promise<Page>;
  route(url: string, run: (route: Route) => Promise<void>): Promise<void>;
  on(event: "page", run: (page: Page) => void): void;
  setDefaultTimeout(ms: number): void;
  close(): Promise<void>;
}
interface Browser {
  version(): string;
  newContext(options: Record<string, unknown>): Promise<Context>;
  close(): Promise<void>;
}

export interface Blocked {
  outcome: "blocked";
  reason: string;
}

export interface OpenOptions {
  /** Path to bytes. Nothing else can be loaded. */
  files: ReadonlyMap<string, Uint8Array>;
  entrypoint?: string;
  query?: string;
  width: number;
  height: number;
  devicePixelRatio?: number;
  clock?: "controlled" | "real";
  framesPerSecond?: number;
  /** Paths of library files, whose own start-up calls are counted apart from the work's. */
  libraries?: string[];
  /**
   * Functions inside those files that turn randomness into object ids and nothing else,
   * such as Three.js `generateUUID`. The file must keep its function names.
   */
  idFunctions?: string[];
  /** Inserted at the start of <head>, where the product's renderer puts its runtime. */
  headScript?: string;
  /** How long one call into the page may take. An endless loop in the work ends there. */
  deadlineMs?: number;
}

/**
 * Requests are answered from memory, but WebRTC, WebTransport and sockets go around that.
 * These send every other connection to a proxy that does not exist.
 */
const NO_NETWORK = [
  "--proxy-server=http://127.0.0.1:1",
  "--proxy-bypass-list=<-loopback>",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];

/** Give calls into the page a deadline. After one is missed, the rest fail at once. */
function limitCalls(page: Page, ms: number): void {
  let stuck = false;
  const limit = (owner: object, names: string[]) => {
    for (const name of names) {
      const real = Reflect.get(owner, name) as (...a: unknown[]) => Promise<unknown>;
      Reflect.set(owner, name, async (...args: unknown[]) => {
        const late = new Error("page code did not finish in time");
        if (stuck) throw late;
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise((_, fail) => {
          timer = setTimeout(() => {
            stuck = true;
            fail(late);
          }, ms);
        });
        const work = Reflect.apply(real, owner, args);
        // If the deadline wins, closing the page makes this fail later. That is expected.
        work.catch(() => undefined);
        try {
          return await Promise.race([work, deadline]);
        } finally {
          clearTimeout(timer);
        }
      });
    }
  };
  limit(page, ["evaluate", "screenshot", "setViewportSize"]);
  limit(page.mouse, ["move", "down", "up"]);
  limit(page.keyboard, ["down", "up"]);
}

const ORIGIN = "https://artwork.invalid/";
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  ttf: "font/ttf",
  json: "application/json",
};

export class LabPage {
  readonly page: Page;
  /** Requests that were refused because the file is not in the bundle. */
  readonly missing: string[];
  readonly errors: string[];
  readonly console: string[];
  readonly #context: Context;
  /** Documents the page went to, or opened, where nothing is watched. */
  readonly #left: string[];
  /** What closed-off frames reported, whose counts nobody can read. */
  readonly #apart: { inputs: Set<string>; lost: boolean };
  #frame = 0;

  constructor(
    page: Page,
    context: Context,
    logs: {
      missing: string[];
      errors: string[];
      console: string[];
      left: string[];
      apart: { inputs: Set<string>; lost: boolean };
    },
  ) {
    this.page = page;
    this.#context = context;
    this.#left = logs.left;
    this.#apart = logs.apart;
    this.missing = logs.missing;
    this.errors = logs.errors;
    this.console = logs.console;
  }

  /** Controlled frames run since the page settled. Frame 0 is the settled page itself. */
  get frame(): number {
    return this.#frame;
  }

  async toFrame(target: number): Promise<void> {
    if (target < this.#frame) throw new RangeError("frames only move forward");
    await this.page.evaluate(async (count: number) => {
      const lab = (globalThis as unknown as { __lab: { step(): Promise<void> } }).__lab;
      for (let i = 0; i < count; i++) await lab.step();
    }, target - this.#frame);
    this.#frame = target;
  }

  /**
   * Let pointer events through. Call it before sending any. Until then they are held back,
   * because Chromium sends a move of its own while some pages load and not others. Returns
   * how many it held back.
   */
  openInput(): Promise<number> {
    return this.page.evaluate("__lab.openInput()");
  }

  async capture(): Promise<Raster & { digest: string; encoded: Uint8Array }> {
    const encoded = await this.page.screenshot({
      type: "png",
      omitBackground: false,
      animations: "allow",
      timeout: 20_000,
    });
    const raster = decodePng(encoded);
    return { ...raster, encoded, digest: rasterDigest(raster.width, raster.height, raster.rgba) };
  }

  /** Outside influences the page actually used, by the names a manifest declares. */
  async externalInputs(): Promise<string[]> {
    const used = await this.page.evaluate<{
      mathRandom: number;
      wallClock: number;
      workers: number;
      network: string[];
    }>("__lab.used");
    const all = [
      ...(used.mathRandom > 0 ? ["math.random"] : []),
      ...(used.wallClock > 0 ? ["wall-clock"] : []),
      // Nothing inside a worker is watched, so its use is itself reported.
      ...(used.workers > 0 ? ["unwatched-worker"] : []),
      ...new Set(this.#left),
      ...new Set([...this.missing, ...used.network].map((url) => `network:${url}`)),
      ...this.#apart.inputs,
    ];
    return [...new Set(all)];
  }

  /** Whether any canvas ever lost its graphics context. Its pictures are then no evidence. */
  async contextLost(): Promise<boolean> {
    return (await this.page.evaluate<boolean>("__lab.contextLost()")) || this.#apart.lost;
  }

  /** Calls libraries made while loading, or only to name objects. Reported, not held against the work. */
  libraryStartup(): Promise<{ mathRandom: number; wallClock: number; ids: number }> {
    return this.page.evaluate("__lab.libraryStartup");
  }

  async close(): Promise<void> {
    await this.#context.close();
  }
}

/** The bundle path a URL asks for. A malformed one names no file. */
function filePath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return url.pathname.slice(1);
  }
}

/** Only a recognised name counts. An unfamiliar or hidden adapter stays unknown. */
export function adapterClass(adapter: string | null): "hardware" | "software" | "unknown" {
  if (adapter === null) return "unknown";
  if (/swiftshader|llvmpipe|softpipe|software|basic render|warp/i.test(adapter)) return "software";
  return /nvidia|geforce|radeon|\bamd\b|intel|apple|mali|adreno/i.test(adapter)
    ? "hardware"
    : "unknown";
}

export class BrowserLab {
  readonly version: string;
  readonly #browser: Browser;

  private constructor(browser: Browser) {
    this.#browser = browser;
    this.version = browser.version();
  }

  /**
   * Start Chromium, or say why it cannot start. A missing browser is `blocked`, never a
   * skipped check that looks like a pass. The browser sandbox stays on.
   */
  static async launch(options: { args?: string[] } = {}): Promise<BrowserLab | Blocked> {
    const load = createRequire(import.meta.url);
    const executablePath = process.env["GART_CHROMIUM_PATH"];
    const flags = options.args ?? [];
    if (
      flags.some((arg) =>
        /^--(?:no-sandbox|disable-(?:namespace|setuid|gpu)-sandbox)(?:=|$)/u.test(arg),
      )
    ) {
      return { outcome: "blocked", reason: "chromium_sandbox_override" };
    }
    let playwright: {
      chromium: {
        launch(o: {
          args: string[];
          chromiumSandbox: true;
          executablePath?: string;
        }): Promise<Browser>;
      };
    };
    try {
      playwright = load("playwright") as typeof playwright;
    } catch {
      return { outcome: "blocked", reason: "playwright_not_installed" };
    }
    try {
      return new BrowserLab(
        await playwright.chromium.launch({
          args: [...NO_NETWORK, ...flags],
          chromiumSandbox: true,
          ...(executablePath === undefined ? {} : { executablePath }),
        }),
      );
    } catch {
      return { outcome: "blocked", reason: "chromium_did_not_start" };
    }
  }

  environment(graphicsApi: Environment["graphicsApi"], adapter: string | null = null): Environment {
    return {
      engine: "chromium",
      engineVersion: this.version,
      graphicsApi,
      adapterClass: graphicsApi.startsWith("webg") ? adapterClass(adapter) : "not-applicable",
      adapter,
    };
  }

  async open(options: OpenOptions): Promise<LabPage> {
    const context = await this.#browser.newContext({
      viewport: { width: options.width, height: options.height },
      deviceScaleFactor: options.devicePixelRatio ?? 1,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "light",
      reducedMotion: "no-preference",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    let wentAway = () => false;
    try {
      context.setDefaultTimeout(20_000);
      const logs = {
        missing: [] as string[],
        errors: [] as string[],
        console: [] as string[],
        left: [] as string[],
        apart: { inputs: new Set<string>(), lost: false },
      };
      wentAway = () => logs.left.length > 0;
      const page = await context.newPage();
      limitCalls(page, options.deadlineMs ?? 30_000);
      let entered = false;
      let leftEarly = () => {};
      let replaced = false;
      const isReplaced = () => replaced;
      const entry = options.entrypoint ?? "index.html";
      await context.route("**/*", async (route) => {
        const request = route.request();
        let top = request.isNavigationRequest();
        try {
          top &&= request.frame().parentFrame() === null;
        } catch {
          // The frame of a new window is not there yet. An error page makes the window
          // appear, and then it is closed. Otherwise it would stay open, unseen.
          logs.left.push("unwatched-window");
          await route.abort("blockedbyclient");
          return;
        }
        if (top && entered) {
          // Going on would discard the record of what the page did, so it stays.
          logs.left.push("unwatched-navigation");
          await route.abort("aborted");
          leftEarly();
          return;
        }
        if (top) entered = true;
        const url = new URL(request.url());
        const path = filePath(url);
        const bytes = url.origin === new URL(ORIGIN).origin ? options.files.get(path) : undefined;
        if (!bytes) {
          logs.missing.push(url.origin === new URL(ORIGIN).origin ? path : url.origin);
          await route.abort("blockedbyclient");
          return;
        }
        let body = Buffer.from(bytes);
        if (path === entry && options.headScript !== undefined) {
          const html = body.toString("utf8");
          const tag = `<script>${options.headScript}</script>`;
          body = Buffer.from(
            /<head[^>]*>/i.test(html)
              ? html.replace(/<head[^>]*>/i, (head) => head + tag)
              : tag + html,
          );
        }
        await route.fulfill({
          status: 200,
          contentType: TYPES[path.split(".").at(-1) ?? ""] ?? "application/octet-stream",
          body,
          headers: { "cache-control": "no-store" },
        });
      });
      context.on("page", (other) => {
        logs.left.push("unwatched-window");
        other.close().catch(() => undefined);
      });
      // Blob and blank documents need no request, so they show only once they are there.
      page.on("framenavigated", (frame) => {
        if (entered && frame.parentFrame() === null && !frame.url().startsWith(ORIGIN)) {
          logs.left.push("unwatched-navigation");
          replaced = true;
        }
      });
      // Errors come twice: from the browser, which leaves out those the work suppressed, and
      // from the lab's own listener, which `document.open` removes. Each is kept once.
      const [byBrowser, byPage] = [new Map<string, number>(), new Map<string, number>()];
      const hear = (mine: Map<string, number>, other: Map<string, number>, message: string) => {
        const times = (mine.get(message) ?? 0) + 1;
        mine.set(message, times);
        if (times > (other.get(message) ?? 0)) logs.errors.push(message);
      };
      page.on("pageerror", (e) => {
        hear(byBrowser, byPage, e.message);
      });
      await page.exposeBinding("__labTell", (_source, kind, what) => {
        if (kind === "error") hear(byPage, byBrowser, what);
        else if (kind === "input") logs.apart.inputs.add(what);
        else logs.apart.lost = true;
      });
      page.on("console", (m) => logs.console.push(`${m.type()}: ${m.text()}`));
      await page.addInitScript(installLab, {
        clock: options.clock ?? "controlled",
        framesPerSecond: options.framesPerSecond ?? 60,
        libraries: options.libraries ?? [],
        idFunctions: options.idFunctions ?? [],
      });
      const left = new Promise((_, fail) => {
        leftEarly = () => {
          fail(new Error("the page went elsewhere"));
        };
      });
      left.catch(() => undefined);
      const loaded = page.goto(`${ORIGIN}${entry}${options.query ?? ""}`, {
        waitUntil: "load",
        timeout: 20_000,
      });
      loaded.catch(() => undefined);
      await Promise.race([loaded, left]);
      await page.evaluate(async () => {
        const g = globalThis as unknown as {
          __lab: { settle(): Promise<void> };
          document: { fonts: { ready: Promise<unknown> } };
        };
        await g.document.fonts.ready;
        for (let i = 0; i < 5; i++) await g.__lab.settle();
      }, null);
      if (isReplaced()) throw new Error("another document took the place of the page");
      return new LabPage(page, context, logs);
    } catch (error) {
      // The call that a new document cuts off can fail before the news of that document
      // arrives, and closing would end the wait for it.
      const cutOff = error instanceof Error && error.message.includes("context was destroyed");
      for (let i = 0; cutOff && !wentAway() && i < 200; i++)
        await new Promise((done) => setTimeout(done, 10));
      await context.close();
      if (wentAway()) throw new Error("the page went elsewhere while loading", { cause: error });
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.#browser.close();
  }
}
