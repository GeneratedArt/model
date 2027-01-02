import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { mimeOf } from "./admission.ts";
import {
  ARTWORK_HEADERS,
  ARTWORK_ORIGIN,
  HOST_HEADERS,
  HOST_ORIGIN,
  HOST_PAGE,
  OBSERVED_PRODUCT_HEADERS,
} from "./browser-policy.ts";
import { Devtools, type Json } from "./devtools.ts";

export interface BrowserLimits {
  wallMs: number;
  memoryBytes: number;
  pids: number;
  /** Share of one CPU, in percent. */
  cpuPercent: number;
  reportBytes: number;
  screenshotBytes: number;
  requests: number;
}
export const BROWSER_LIMITS: BrowserLimits = {
  wallMs: 20_000,
  memoryBytes: 1024 * 1024 * 1024,
  pids: 256,
  cpuPercent: 200,
  reportBytes: 16 * 1024,
  screenshotBytes: 8 * 1024 * 1024,
  requests: 256,
};

/** `embed` loads the artwork in the host page. `direct` opens it like a capture does. */
export type Mode = "embed" | "direct";
export type BrowserOutcome =
  | "RENDERED"
  | "TIMEOUT"
  | "CANCELLED"
  | "MEMORY_LIMIT"
  | "OUTPUT_LIMIT"
  | "REQUEST_LIMIT"
  | "BROWSER_FAILED"
  | "CLEANUP_FAILED";

export interface BrowserRun {
  outcome: BrowserOutcome;
  report: string | null;
  screenshot: Buffer | null;
  browserVersion: string | null;
  events: { refusedRequests: number; popups: number; downloads: number; workers: number };
  /** The artwork ran in its own frame process and the top page stayed put. */
  separateProcess: boolean;
  topNavigated: boolean;
  processes: {
    total: number;
    unprivileged: boolean;
    ownNetwork: boolean;
    filtered: boolean;
    hostFilesHidden: boolean;
  };
  survivors: number;
  clean: boolean;
  wallMs: number;
  peakMemoryBytes?: number | null;
}

const CGROUP = "/sys/fs/cgroup";
const HOST_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" };

export function browserPath(): string {
  return process.env["GART_CHROMIUM"] ?? "/opt/pw-browsers/chromium";
}

/** What must exist before anything starts. Null means that it can be tried. */
export function missingRequirement(): string | null {
  if (process.platform !== "linux") return "linux";
  if (process.getuid?.() !== 0) return "namespaceSetup";
  try {
    for (const root of browserCgroupRoots()) accessSync(root, constants.W_OK);
  } catch {
    return "cgroups";
  }
  try {
    for (const file of ["/usr/bin/unshare", "/usr/bin/setpriv", browserPath()])
      accessSync(file, constants.X_OK);
  } catch {
    return "browser";
  }
  return null;
}

/** Joins the cgroups first, so every later process inherits the limits. */
const JOIN = `while [ "$1" != -- ]; do echo $$ > "$1/cgroup.procs"; shift; done
shift; exec "$@"`;
const HIDDEN = ["/home", "/root", "/run", "/var/tmp", "/mnt", "/workspace", "/media", "/srv"];
/** Hides writable and user directories, then drops every privilege. */
const ENTER = `mount -t tmpfs -o size=128m,mode=1777,nosuid,nodev tmpfs /tmp
mount -t tmpfs -o size=256m,mode=1777,nosuid,nodev,noexec tmpfs /dev/shm
for d in ${HIDDEN.join(" ")}; do
  if [ -d "$d" ]; then mount -t tmpfs -o size=64k,mode=755,nosuid,nodev,noexec tmpfs "$d"; fi
done
cd /
exec setpriv --reuid 65534 --regid 65534 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs "$@"`;

const FLAGS = [
  "--headless",
  "--remote-debugging-pipe",
  "--user-data-dir=/tmp/profile",
  "--site-per-process",
  "--disable-gpu",
  "--disable-software-rasterizer",
  "--disable-3d-apis",
  "--disable-extensions",
  "--disable-sync",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-breakpad",
  "--no-first-run",
  "--mute-audio",
  "--force-device-scale-factor=1",
  "--window-size=512,512",
];

export function browserCgroupRoots(): string[] {
  if (!existsSync(`${CGROUP}/cgroup.controllers`))
    return ["memory", "pids", "cpu"].map((controller) => `${CGROUP}/${controller}`);
  const root = resolve(process.env["GART_BROWSER_CGROUP_PARENT"] ?? CGROUP);
  if (root !== CGROUP && !root.startsWith(`${CGROUP}/`)) throw new Error("invalid cgroup parent");
  const controls = readFileSync(`${root}/cgroup.subtree_control`, "utf8").trim().split(/\s+/u);
  if (!["memory", "pids", "cpu"].every((controller) => controls.includes(controller)))
    throw new Error("cgroup controllers unavailable");
  return [root];
}

class Cgroups {
  readonly paths = browserCgroupRoots().map(
    (root) => `${root}/gart-artwork-${randomBytes(6).toString("hex")}`,
  );

  constructor(limits: BrowserLimits) {
    try {
      this.#apply(limits);
    } catch (err) {
      this.remove();
      throw err;
    }
  }

  #apply(limits: BrowserLimits) {
    const [memory, pids, cpu] = this.paths as [string, string?, string?];
    for (const path of this.paths) mkdirSync(path);
    const set = (file: string, value: string) => {
      writeFileSync(file, value);
      if (readFileSync(file, "utf8").trim() !== value) throw new Error("limit was not applied");
    };
    const memoryLimit = Math.floor(limits.memoryBytes / 4096) * 4096;
    if (memoryLimit === 0) throw new Error("invalid memory limit");
    if (pids && cpu) {
      set(`${memory}/memory.limit_in_bytes`, String(memoryLimit));
      set(`${memory}/memory.memsw.limit_in_bytes`, String(memoryLimit));
      set(`${pids}/pids.max`, String(limits.pids));
      set(`${cpu}/cpu.cfs_period_us`, "100000");
      set(`${cpu}/cpu.cfs_quota_us`, String(limits.cpuPercent * 1000));
    } else {
      set(`${memory}/memory.max`, String(memoryLimit));
      set(`${memory}/memory.swap.max`, "0");
      set(`${memory}/pids.max`, String(limits.pids));
      set(`${memory}/cpu.max`, `${limits.cpuPercent * 1000} 100000`);
      accessSync(`${memory}/cgroup.kill`, constants.W_OK);
    }
    if (!Number.isSafeInteger(this.oomKills())) throw new Error("memory counter unavailable");
  }

  processes(): number[] {
    const path = this.paths[1] ?? this.paths[0];
    return readFileSync(`${path}/cgroup.procs`, "utf8").split("\n").filter(Boolean).map(Number);
  }

  oomKills(): number {
    const file = this.paths.length === 1 ? "memory.events" : "memory.oom_control";
    const text = readFileSync(`${this.paths[0]}/${file}`, "utf8");
    return Number(/^oom_kill (\d+)$/m.exec(text)?.[1] ?? NaN);
  }

  peakMemoryBytes(): number | null {
    try {
      const file = this.paths.length === 1 ? "memory.peak" : "memory.max_usage_in_bytes";
      const bytes = Number(readFileSync(`${this.paths[0]}/${file}`, "utf8"));
      return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
    } catch {
      return null;
    }
  }

  killAll() {
    if (this.paths.length === 1) {
      writeFileSync(`${this.paths[0]}/cgroup.kill`, "1");
      return;
    }
    for (const pid of this.processes()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It ended by itself.
      }
    }
  }

  remove() {
    for (const path of this.paths) {
      try {
        rmdirSync(path);
      } catch {
        // Reported by `left`.
      }
    }
  }

  left(): boolean {
    return this.paths.some(existsSync);
  }
}

/** Removes empty groups of a harness that was killed. New ones get time to fill. */
export function sweepCgroups(now = Date.now(), minAgeMs = 10 * 60_000): void {
  for (const root of browserCgroupRoots())
    for (const name of readdirSync(root)) {
      if (!/^gart-artwork-[0-9a-f]{12}$/.test(name)) continue;
      const path = `${root}/${name}`;
      try {
        // The kernel refuses to remove a group that still holds a process.
        if (now - statSync(path).ctimeMs >= minAgeMs) rmdirSync(path);
      } catch {
        // In use, or removed by another harness.
      }
    }
}

/** Reads the live processes instead of trusting the launch flags. */
function inspect(pids: number[]): BrowserRun["processes"] {
  const hostNetwork = readlinkSync("/proc/self/ns/net");
  let total = 0;
  let unprivileged = true;
  let ownNetwork = true;
  let hostFilesHidden = true;
  let main = 0;
  let renderers = 0;
  let filteredRenderers = 0;
  for (const pid of pids) {
    try {
      // Chromium child processes rewrite their arguments as one string.
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/);
      if (!command[0]?.includes("chrome")) continue;
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const network = readlinkSync(`/proc/${pid}/ns/net`);
      const primary = !command.some((c) => c.startsWith("--type="));
      if (primary) {
        main++;
        // Children get a user namespace of their own, so this holds for the first process only.
        if (!/^CapBnd:\t0+$/m.test(status)) unprivileged = false;
        if (
          HIDDEN.some(
            (dir) =>
              existsSync(dir) && statSync(`/proc/${pid}/root${dir}`).dev === statSync(dir).dev,
          )
        )
          hostFilesHidden = false;
      }
      total++;
      if (!/^Uid:\t65534\t65534\t65534\t65534$/m.test(status)) unprivileged = false;
      if (!/^NoNewPrivs:\t1$/m.test(status)) unprivileged = false;
      if (network === hostNetwork) ownNetwork = false;
      if (command.includes("--type=renderer")) {
        renderers++;
        if (/^Seccomp:\t2$/m.test(status) && !command.includes("--no-sandbox")) filteredRenderers++;
      }
    } catch {
      // Recheck with the next process scan. A missing observation cannot prove isolation.
      ownNetwork = false;
      hostFilesHidden = false;
    }
  }
  return {
    total,
    unprivileged: main > 0 && unprivileged,
    hostFilesHidden: main > 0 && hostFilesHidden,
    ownNetwork: total > 0 && ownNetwork,
    filtered: renderers > 0 && filteredRenderers === renderers,
  };
}

export interface BrowserRules {
  artworkHeaders: Readonly<Record<string, string>>;
  hostHeaders: Readonly<Record<string, string>>;
  hostPage: string;
}
const STRICT: BrowserRules = {
  artworkHeaders: ARTWORK_HEADERS,
  hostHeaders: HOST_HEADERS,
  hostPage: HOST_PAGE,
};
/** The stricter host page and network stay in place. Only the artwork headers differ. */
export const PRODUCT_HEADER_RULES: BrowserRules = {
  ...STRICT,
  artworkHeaders: OBSERVED_PRODUCT_HEADERS,
};

/**
 * Not exported by the package. It checks no permission, so callers must go
 * through `runFixture`, which accepts fixture names only.
 */
export async function runBrowser(
  files: ReadonlyMap<string, Buffer>,
  mode: Mode,
  limits: BrowserLimits,
  cancel?: AbortSignal,
  rules: BrowserRules = STRICT,
  tokenHash?: string,
  launcher = browserPath(),
): Promise<BrowserRun> {
  const started = performance.now();
  // Checked by the caller, so it cannot change the page around it.
  const query = tokenHash === undefined ? "" : `?hash=${tokenHash}`;
  const run: BrowserRun = {
    outcome: "BROWSER_FAILED",
    report: null,
    screenshot: null,
    browserVersion: null,
    events: { refusedRequests: 0, popups: 0, downloads: 0, workers: 0 },
    separateProcess: false,
    topNavigated: false,
    processes: {
      total: 0,
      unprivileged: false,
      ownNetwork: false,
      filtered: false,
      hostFilesHidden: false,
    },
    survivors: 0,
    clean: false,
    wallMs: 0,
  };
  const groups = new Cgroups(limits);
  const child = spawn(
    "/bin/sh",
    [
      ...["-euc", JOIN, "sh", ...groups.paths, "--"],
      ...["unshare", "--net", "--ipc", "--uts", "--mount", "--pid", "--fork", "--kill-child"],
      ...["--mount-proc", "/bin/sh", "-euc", ENTER, "sh", launcher, ...FLAGS],
    ],
    { env: { ...HOST_ENV, HOME: "/tmp" }, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    child.once("error", () => {
      resolve();
    });
  });

  // One promise carries the first reason to stop.
  let stop: (outcome: BrowserOutcome) => void = () => undefined;
  const stopped = new Promise<BrowserOutcome>((resolve) => (stop = resolve));
  void exited.then(() => {
    stop("BROWSER_FAILED");
  });
  const timer = setTimeout(() => {
    stop("TIMEOUT");
  }, limits.wallMs);
  const onCancel = () => {
    stop("CANCELLED");
  };
  if (cancel?.aborted) onCancel();
  cancel?.addEventListener("abort", onCancel, { once: true });

  let reported: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => (reported = resolve));
  let requests = 0;
  let pageTarget = "";
  let navigations = 0;
  const swallow = () => undefined;

  const answer = (params: Json, session: string | undefined) => {
    const id = params["requestId"];
    if (++requests > limits.requests) {
      stop("REQUEST_LIMIT");
      return;
    }
    const url = new URL((params["request"] as { url: string }).url);
    const path = url.pathname.slice(1);
    const body =
      url.origin === ARTWORK_ORIGIN
        ? files.get(path)
        : url.origin === HOST_ORIGIN && path === ""
          ? Buffer.from(rules.hostPage.replace("/index.html", `/index.html${query}`))
          : undefined;
    if (!body) {
      run.events.refusedRequests++;
      devtools
        .send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }, session)
        .catch(swallow);
      return;
    }
    const headers =
      url.origin === HOST_ORIGIN
        ? rules.hostHeaders
        : { ...rules.artworkHeaders, "content-type": mimeOf(path) ?? "application/octet-stream" };
    devtools
      .send(
        "Fetch.fulfillRequest",
        {
          requestId: id,
          responseCode: 200,
          responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
          body: body.toString("base64"),
        },
        session,
      )
      .catch(swallow);
  };

  /** Every new page or frame is paused until these rules are in place. */
  const prepare = async (session: string) => {
    await Promise.all([
      devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, session),
      devtools.send("Page.enable", {}, session),
      devtools.send("Runtime.enable", {}, session),
      devtools.send("Runtime.addBinding", { name: "gaReport" }, session),
      devtools.send(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        session,
      ),
    ]);
    await devtools.send("Runtime.runIfWaitingForDebugger", {}, session).catch(swallow);
  };

  const devtools = new Devtools(
    child.stdio[3] as Writable,
    child.stdio[4] as Readable,
    (method, params, session) => {
      switch (method) {
        case "Fetch.requestPaused":
          answer(params, session);
          break;
        case "Runtime.bindingCalled": {
          const payload = String(params["payload"]);
          if (Buffer.byteLength(payload) > limits.reportBytes) stop("OUTPUT_LIMIT");
          else run.report ??= payload;
          reported();
          break;
        }
        case "Target.attachedToTarget": {
          const info = params["targetInfo"] as { type: string };
          if (info.type === "iframe") {
            run.separateProcess = true;
            prepare(params["sessionId"] as string).catch(swallow);
          } else if (info.type.includes("worker")) run.events.workers++;
          break;
        }
        case "Target.targetCreated": {
          const info = params["targetInfo"] as { type: string; targetId: string };
          if (pageTarget && info.type === "page" && info.targetId !== pageTarget) {
            run.events.popups++;
            devtools.send("Target.closeTarget", { targetId: info.targetId }).catch(swallow);
          }
          break;
        }
        case "Browser.downloadWillBegin":
          run.events.downloads++;
          break;
        case "Page.frameNavigated":
          if (
            (params["frame"] as { parentId?: string }).parentId === undefined &&
            ++navigations > 1
          )
            run.topNavigated = true;
          break;
        case "Page.javascriptDialogOpening":
          devtools.send("Page.handleJavaScriptDialog", { accept: false }, session).catch(swallow);
          break;
        case "Inspector.targetCrashed":
          stop("BROWSER_FAILED");
          break;
      }
    },
  );

  const drive = async (): Promise<BrowserOutcome> => {
    run.browserVersion = String((await devtools.send("Browser.getVersion"))["product"]);
    await devtools.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    await devtools.send("Target.setDiscoverTargets", { discover: true });
    pageTarget = (await devtools.send("Target.createTarget", { url: "about:blank" }))[
      "targetId"
    ] as string;
    const session = (
      await devtools.send("Target.attachToTarget", { targetId: pageTarget, flatten: true })
    )["sessionId"] as string;
    await prepare(session);
    const url = mode === "embed" ? `${HOST_ORIGIN}/` : `${ARTWORK_ORIGIN}/index.html${query}`;
    const navigation = await devtools.send("Page.navigate", { url }, session);
    if (navigation["errorText"]) return "BROWSER_FAILED";
    await ready;
    // The browser may be starting a spare renderer, which is unfiltered for a
    // moment. The last look counts, so one that stays that way still fails.
    for (let i = 0; i < 20; i++) {
      run.processes = inspect(groups.processes());
      if (
        run.processes.filtered &&
        run.processes.unprivileged &&
        run.processes.ownNetwork &&
        run.processes.hostFilesHidden
      )
        break;
      await sleep(50);
    }
    const shot = await devtools.send("Page.captureScreenshot", { format: "png" }, session);
    const image = Buffer.from(String(shot["data"]), "base64");
    if (image.length > limits.screenshotBytes) return "OUTPUT_LIMIT";
    run.screenshot = image;
    return "RENDERED";
  };

  try {
    run.outcome = await Promise.race([
      stopped,
      drive().catch(async () => {
        // The pipe closes just before the exit or the cancellation is known.
        await sleep(50);
        return "BROWSER_FAILED" as const;
      }),
    ]);
    if (run.processes.total === 0) run.processes = inspect(groups.processes());
    const kills = groups.oomKills();
    if (!Number.isSafeInteger(kills)) run.outcome = "BROWSER_FAILED";
    else if (kills > 0) run.outcome = "MEMORY_LIMIT";
  } finally {
    clearTimeout(timer);
    cancel?.removeEventListener("abort", onCancel);
    devtools.close();
    // The browser gets no chance to refuse: init of its namespace is killed.
    child.kill("SIGKILL");
    // The launcher may not have joined its cgroup yet, so wait for it first.
    await exited;
    try {
      for (let i = 0; i < 100 && groups.processes().length > 0; i++) {
        groups.killAll();
        await sleep(20);
      }
      run.survivors = groups.processes().length;
      run.peakMemoryBytes = groups.peakMemoryBytes();
      // The kernel can hold a cgroup briefly after its last process has gone.
      for (let i = 0; i < 50 && groups.left(); i++) {
        groups.remove();
        if (groups.left()) await sleep(20);
      }
      run.clean = run.survivors === 0 && !groups.left();
    } catch {
      run.clean = false;
    }
    run.wallMs = Math.round(performance.now() - started);
  }
  if (!run.clean) run.outcome = "CLEANUP_FAILED";
  if (
    run.outcome === "RENDERED" &&
    (!run.processes.unprivileged ||
      !run.processes.ownNetwork ||
      !run.processes.filtered ||
      !run.processes.hostFilesHidden ||
      run.topNavigated ||
      (mode === "embed" && !run.separateProcess))
  )
    run.outcome = "BROWSER_FAILED";
  // A partial result must not look like a finished one.
  if (run.outcome !== "RENDERED") run.screenshot = null;
  return run;
}
