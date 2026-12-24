import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { digestOf, sha256 } from "@generatedart/security-policy";
import { CONTAINER_UID, ociSpec } from "./oci.ts";
import type { Limits } from "./types.ts";

const HOST_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" };

export interface Toolchain {
  path: string;
  digest: string;
  libraries: string[];
  filesDigest: string;
}

function tool(name: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(name, args, {
    env: HOST_ENV,
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  // stdout is null when the program could not start, whatever the types say.
  const out: unknown = r.stdout;
  return { ok: r.status === 0, out: typeof out === "string" ? out : "" };
}

/** Raw result of one container. Interpretation belongs to runner.ts. */
export interface ContainerResult {
  exitCode: number | null;
  stop: "TIMEOUT" | "CANCELLED" | "OUTPUT_LIMIT" | null;
  oomKills: number;
  pidLimitHits: number;
  /** Read back from the kernel: memory, and memory plus swap. */
  memoryLimit: number;
  swapLimit: number;
  stdout: Buffer;
  stderr: Buffer;
  wallMs: number;
  survivors: number;
}

/**
 * Drives runc. State lives in `stateDir`, which must be a root-owned directory
 * outside any checkout.
 */
export class Engine {
  readonly stateDir: string;
  readonly #runcRoot: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.#runcRoot = join(stateDir, "runc");
    mkdirSync(stateDir, { recursive: true, mode: 0o711 });
    chmodSync(stateDir, 0o711);
    mkdirSync(this.#runcRoot, { recursive: true, mode: 0o700 });
    this.sweep();
  }

  /** Copies a pinned binary into root-owned state and checks the copy. */
  installToolchain(source: string, pin: string): Toolchain | null {
    const dir = join(this.stateDir, "toolchains");
    const path = join(dir, pin.replace("sha256:", ""));
    if (!existsSync(path)) {
      if (!existsSync(source)) return null;
      mkdirSync(dir, { recursive: true, mode: 0o711 });
      const tmp = `${path}.${randomBytes(6).toString("hex")}`;
      copyFileSync(source, tmp);
      if (sha256(readFileSync(tmp)) !== pin) {
        rmSync(tmp, { force: true });
        return null;
      }
      chmodSync(tmp, 0o555);
      renameSync(tmp, path);
    } else if (sha256(readFileSync(path)) !== pin) return null;
    // The binary is pinned at this point, so running the loader on it is safe.
    const listed = tool("ldd", [path]);
    if (!listed.ok) return null;
    const libraries = [...listed.out.matchAll(/(?:=> )?(\/[^\s]+) \(0x/g)].flatMap(
      (m) => m[1] ?? [],
    );
    // Library versions follow the host distribution. They are recorded, not pinned.
    return {
      path,
      digest: pin,
      libraries,
      filesDigest: digestOf([pin, ...libraries.map((l) => [l, sha256(readFileSync(l))])]),
    };
  }

  /** A fresh job directory. `owner` lets a later sweep recognise a dead runner. */
  createWorkspace(outputBytes: number): Workspace {
    const dir = mkdtempSync(join(this.stateDir, "job-"));
    chmodSync(dir, 0o711);
    writeFileSync(join(dir, "owner"), ownerTag(process.pid) ?? "");
    const hostIdBase = 1_000_000 + ((65536 * randomBytes(2).readUInt16LE(0)) % 4_000_000_000);
    const w: Workspace = {
      dir,
      input: join(dir, "input"),
      output: join(dir, "output"),
      rootfs: join(dir, "rootfs"),
      hostIdBase,
    };
    for (const d of [w.input, w.output, w.rootfs]) mkdirSync(d, { mode: 0o755 });
    const owner = hostIdBase + CONTAINER_UID;
    const mounted = tool("mount", [
      "-t",
      "tmpfs",
      "-o",
      `size=${outputBytes},nr_inodes=1024,mode=700,uid=${owner},gid=${owner},nosuid,nodev,noexec`,
      "tmpfs",
      w.output,
    ]);
    if (!mounted.ok) {
      this.destroyWorkspace(w);
      throw new Error("output mount failed");
    }
    return w;
  }

  destroyWorkspace(w: { dir: string }): boolean {
    const output = join(w.dir, "output");
    if (isMounted(output)) tool("umount", [output]);
    if (isMounted(output)) return false;
    rmSync(w.dir, { recursive: true, force: true });
    return !existsSync(w.dir);
  }

  async run(
    w: Workspace,
    toolchain: Toolchain,
    argv: readonly string[],
    limits: Limits,
    cancel?: AbortSignal,
  ): Promise<ContainerResult> {
    const id = `gart-${randomBytes(8).toString("hex")}`;
    for (const d of ["proc", "dev", "scratch", "input", "output", "toolchain"])
      mkdirSync(join(w.rootfs, d), { recursive: true, mode: 0o755 });
    for (const file of ["/toolchain/node", ...toolchain.libraries]) {
      mkdirSync(join(w.rootfs, dirname(file)), { recursive: true, mode: 0o755 });
      closeSync(openSync(join(w.rootfs, file), "a", 0o755));
    }
    const spec = ociSpec({
      rootfs: w.rootfs,
      input: w.input,
      output: w.output,
      toolchain: toolchain.path,
      libraries: toolchain.libraries,
      argv,
      limits,
      hostIdBase: w.hostIdBase,
      cgroup: `gart-runner-${id}`,
    });
    writeFileSync(join(w.dir, "config.json"), JSON.stringify(spec), { mode: 0o600 });
    writeFileSync(join(w.dir, "container"), id);

    const started = performance.now();
    const child = spawn(
      "runc",
      ["--root", this.#runcRoot, "run", "--keep", "--bundle", w.dir, id],
      { env: HOST_ENV, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stop: ContainerResult["stop"] = null;
    let exited = false;
    const halt = (why: NonNullable<ContainerResult["stop"]>) => {
      if (stop || exited) return;
      stop = why;
      void this.#kill(id, () => exited, child);
    };
    const buffers: [Buffer[], Buffer[]] = [[], []];
    let received = 0;
    [child.stdout, child.stderr].forEach((stream, i) => {
      stream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > limits.stdioBytes) halt("OUTPUT_LIMIT");
        else buffers[i as 0 | 1].push(chunk);
      });
    });
    const timer = setTimeout(() => {
      halt("TIMEOUT");
    }, limits.wallMs);
    const onAbort = () => {
      halt("CANCELLED");
    };
    cancel?.addEventListener("abort", onAbort, { once: true });
    if (cancel?.aborted) onAbort();
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", () => {
        resolve(null);
      });
      child.on("close", (code) => {
        resolve(code);
      });
    });
    exited = true;
    clearTimeout(timer);
    cancel?.removeEventListener("abort", onAbort);
    const wallMs = Math.round(performance.now() - started);
    const pressure = this.#pressure(id);
    const survivors = this.#remove(id, w.hostIdBase);
    return {
      exitCode,
      stop,
      ...pressure,
      stdout: Buffer.concat(buffers[0]),
      stderr: Buffer.concat(buffers[1]),
      wallMs,
      survivors,
    };
  }

  /** Killing PID 1 of the namespace makes the kernel kill every descendant. */
  async #kill(id: string, done: () => boolean, child: ReturnType<typeof spawn>): Promise<void> {
    for (let i = 0; i < 50 && !done(); i++) {
      tool("runc", ["--root", this.#runcRoot, "kill", id, "KILL"]);
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!done()) {
      tool("runc", ["--root", this.#runcRoot, "delete", "--force", id]);
      child.kill("SIGKILL");
    }
  }

  #pressure(
    id: string,
  ): Pick<ContainerResult, "oomKills" | "pidLimitHits" | "memoryLimit" | "swapLimit"> {
    // An unreadable counter is NaN, and the runner treats NaN as a fault.
    const read = (path: string | undefined, key = ""): number => {
      if (!path) return NaN;
      try {
        return Number(
          new RegExp(`^${key && `${key} `}(\\d+)$`, "m").exec(readFileSync(path, "utf8"))?.[1] ??
            NaN,
        );
      } catch {
        return NaN;
      }
    };
    try {
      const paths = (
        JSON.parse(readFileSync(join(this.#runcRoot, id, "state.json"), "utf8")) as {
          cgroup_paths: Record<string, string>;
        }
      ).cgroup_paths;
      // On a hybrid host the unified path exists but the controllers are v1.
      const v2 = paths[""];
      const pids = paths["pids"] ?? v2;
      return {
        oomKills: paths["memory"]
          ? read(join(paths["memory"], "memory.oom_control"), "oom_kill")
          : read(v2 && join(v2, "memory.events"), "oom_kill"),
        memoryLimit: paths["memory"]
          ? read(join(paths["memory"], "memory.limit_in_bytes"))
          : read(v2 && join(v2, "memory.max")),
        // The v2 file counts swap alone, the v1 file counts both.
        swapLimit: paths["memory"]
          ? read(join(paths["memory"], "memory.memsw.limit_in_bytes"))
          : read(v2 && join(v2, "memory.max")) + read(v2 && join(v2, "memory.swap.max")),
        pidLimitHits: read(pids && join(pids, "pids.events"), "max"),
      };
    } catch {
      return { oomKills: NaN, pidLimitHits: NaN, memoryLimit: NaN, swapLimit: NaN };
    }
  }

  /** Returns how many processes outlived the container. Zero is required. */
  #remove(id: string, hostIdBase: number): number {
    tool("runc", ["--root", this.#runcRoot, "delete", "--force", id]);
    let left = 0;
    for (let i = 0; i < 20; i++) {
      left = processesInRange(hostIdBase) + (existsSync(join(this.#runcRoot, id)) ? 1 : 0);
      if (left === 0) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    return left;
  }

  /** Clears what a crashed runner left behind. Live runners are not touched. */
  sweep(): number {
    let swept = 0;
    for (const name of readdirSync(this.stateDir)) {
      if (!name.startsWith("job-")) continue;
      const dir = join(this.stateDir, name);
      let tag = "";
      try {
        tag = readFileSync(join(dir, "owner"), "utf8");
      } catch {
        /* created but not yet tagged, or damaged */
      }
      const pid = Number(tag.split(":")[0]);
      if (tag === "" || (pid > 0 && ownerTag(pid) === tag)) continue;
      try {
        const id = readFileSync(join(dir, "container"), "utf8");
        if (/^gart-[0-9a-f]{16}$/.test(id))
          tool("runc", ["--root", this.#runcRoot, "delete", "--force", id]);
      } catch {
        /* no container was started */
      }
      if (this.destroyWorkspace({ dir })) swept++;
    }
    return swept;
  }
}

export interface Workspace {
  dir: string;
  input: string;
  output: string;
  rootfs: string;
  hostIdBase: number;
}

/** Process id plus start time, so a reused pid is not mistaken for the owner. */
function ownerTag(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return `${pid}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
  } catch {
    return null;
  }
}

function isMounted(path: string): boolean {
  return readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some((line) => line.split(" ")[4] === path);
}

function processesInRange(base: number): number {
  let n = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const uid = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${name}/status`, "utf8"))?.[1]);
      if (uid >= base && uid < base + 65536) n++;
    } catch {
      /* exited while being read */
    }
  }
  return n;
}
