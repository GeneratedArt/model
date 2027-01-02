import { chmodSync, existsSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digestOf } from "@generatedart/security-policy";
import type { Engine, Toolchain } from "./engine.ts";
import type { Limits } from "./types.ts";

export interface Capability {
  status: "AVAILABLE" | "BLOCKED";
  /** A container shares the host kernel. This runner never reports "vm". */
  level: "none" | "container";
  checks: Record<string, boolean>;
  blockedBy: string | null;
  digest: string;
}

const CANARY_LIMITS: Limits = {
  wallMs: 10_000,
  memoryBytes: 96 * 1024 * 1024,
  pids: 16,
  cpus: 1,
  stdioBytes: 65536,
  scratchBytes: 1024 * 1024,
  outputBytes: 1024 * 1024,
  inputBytes: 65536,
  inputFiles: 10,
};

const NAMESPACES = ["pid", "net", "ipc", "uts", "mnt", "user", "cgroup"];

/** Runs inside the container and reports what it could and could not do. */
const CANARY = `
const fs = require("fs"), net = require("net"), os = require("os"), cp = require("child_process");
const status = fs.readFileSync("/proc/self/status", "utf8");
const field = (n) => new RegExp("^" + n + ":\\\\s+(\\\\S+)", "m").exec(status)?.[1];
const refused = (f, ...codes) => { try { f(); return false; } catch (e) { return codes.includes(e.code); } };
const out = {
  unprivileged: process.getuid() === 1000 && process.getgroups().every((g) => g === 1000),
  noCapabilities: ["CapEff", "CapPrm", "CapBnd", "CapAmb", "CapInh"].every((n) => /^0+$/.test(field(n))),
  noNewPrivileges: field("NoNewPrivs") === "1",
  seccomp: field("Seccomp") === "2",
  readOnlyRoot: refused(() => fs.writeFileSync("/x", "x"), "EROFS") && refused(() => fs.writeFileSync("/toolchain/x", "x"), "EROFS"),
  readOnlyInput: refused(() => fs.writeFileSync("/input/x", "x"), "EROFS") && refused(() => fs.writeFileSync("/input/canary.js", "x"), "EROFS", "EACCES"),
  ownProcessesOnly: process.pid === 1 && fs.readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n)).length === 1,
  cleanEnvironment: Object.keys(process.env).sort().join() === "HOME,LANG,OUTPUT_DIR,PATH,TMPDIR,TZ",
  noHostFiles: [process.argv[2], "/run", "/var", "/root", "/home", "/etc", "/sys", "/usr/bin"].every((p) => !fs.existsSync(p)),
  loopbackOnly: Object.keys(os.networkInterfaces()).every((n) => n === "lo") && fs.readFileSync("/proc/net/route", "utf8").trim().split("\\n").length === 1,
  procMasked: ["kcore", "keys", "timer_list", "sched_debug", "interrupts"].every((n) => {
      try { return fs.readFileSync("/proc/" + n).length === 0; } catch (e) { return e.code === "ENOENT"; } })
    && ["bus", "fs", "irq", "sys", "sysrq-trigger"].every((n) => !fs.existsSync("/proc/" + n)
      || new RegExp(" /proc/" + n + " ro[, ]").test(fs.readFileSync("/proc/self/mountinfo", "utf8"))),
  namespaces: ${JSON.stringify(NAMESPACES)}.map((n) => fs.readlinkSync("/proc/self/ns/" + n)),
  boundedScratch: refused(() => fs.writeFileSync("/scratch/big", Buffer.alloc(2 << 20)), "ENOSPC"),
  boundedOutput: refused(() => { fs.writeFileSync("/output/a", Buffer.alloc(700000)); fs.writeFileSync("/output/b", Buffer.alloc(700000)); }, "ENOSPC"),
};
const socket = net.connect({ host: "192.0.2.1", port: 9 });
socket.setTimeout(2000, () => finish(false));
socket.on("connect", () => finish(false));
socket.on("error", (e) => finish(e.code === "ENETUNREACH"));
function finish(blocked) { out.networkBlocked = blocked; console.log(JSON.stringify(out)); process.exit(0); }
`;
/**
 * Calls the kernel answers in another way when the filter is missing: with bad
 * arguments they fail as EINVAL, EFAULT or ESRCH, or succeed. EPERM therefore
 * comes from the filter. clone3 must be ENOSYS, so that libc falls back.
 */
const SYSCALLS = `
my %want = (
  unshare => [272, 1, 0], keyctl => [250, 1, -1, 0, 0], add_key => [248, 1, 0, 0, 0, 0, 0],
  ptrace => [101, 1, -1, 0, 0, 0], kcmp => [312, 1, 0, 0, 0, 0, 0], personality => [135, 1, 0xffffffff],
  process_vm_readv => [310, 1, 0, 0, 0, 0, 0, 0], io_uring_setup => [425, 1, 0, 0],
  clone_newuser => [56, 1, 0x10000200, 0, 0, 0, 0], clone3 => [435, 38, 0, 0],
  socket_vsock => [41, 1, 40, 1, 0], socket_alg => [41, 1, 38, 5, 0],
);
my $bad = 0;
for my $name (keys %want) {
  my ($number, $errno, @args) = @{$want{$name}};
  $! = 0;
  my $r = syscall($number, @args);
  $bad++ unless $r == -1 && $! + 0 == $errno;
}
print "checked ", scalar(keys %want), " bad $bad";
`;
const PERL = "/usr/bin/perl";

const EXPECTED = [
  "unprivileged",
  "noCapabilities",
  "noNewPrivileges",
  "seccomp",
  "readOnlyRoot",
  "readOnlyInput",
  "ownProcessesOnly",
  "cleanEnvironment",
  "noHostFiles",
  "loopbackOnly",
  "procMasked",
  "boundedScratch",
  "boundedOutput",
  "networkBlocked",
];

/**
 * Establishes isolation by exercising it. A property that was not observed is
 * false, and one false property blocks the runner.
 */
export async function probe(
  engine: Engine | null,
  toolchain: Toolchain | null,
  hostChecks: Record<string, boolean> = {},
): Promise<Capability> {
  const checks: Record<string, boolean> = {
    ...hostChecks,
    runtimePresent: engine !== null,
    toolchainPinned: toolchain !== null,
  };
  const finish = (): Capability => {
    const blockedBy = Object.keys(checks).find((k) => !checks[k]) ?? null;
    const level = blockedBy ? "none" : "container";
    return {
      status: blockedBy ? "BLOCKED" : "AVAILABLE",
      level,
      checks,
      blockedBy,
      digest: digestOf({ level, checks }),
    };
  };
  if (!engine || !toolchain) return finish();

  const attempt = async (script: string, args: string[], limits = CANARY_LIMITS) => {
    const w = engine.createWorkspace(limits.outputBytes);
    try {
      writeFileSync(join(w.input, "canary.js"), script, { mode: 0o444 });
      return await engine.run(w, toolchain, ["/input/canary.js", ...args], limits);
    } finally {
      if (!engine.destroyWorkspace(w)) checks["cleanup"] = false;
    }
  };
  // A world-readable host file proves that absence is due to the mount
  // namespace and not to file permissions.
  const sentinelDir = join(engine.stateDir, "sentinel");
  mkdirSync(sentinelDir, { recursive: true });
  const sentinel = join(sentinelDir, "visible-on-host");
  writeFileSync(sentinel, "synthetic");
  chmodSync(sentinel, 0o644);
  try {
    const main = await attempt(CANARY, [sentinel]);
    let seen: Record<string, unknown> = {};
    try {
      seen = JSON.parse(main.stdout.toString("utf8")) as Record<string, unknown>;
    } catch {
      /* leaves every property false */
    }
    checks["sentinelExists"] = existsSync(sentinel);
    for (const name of EXPECTED) checks[name] = seen[name] === true;
    const inside = Array.isArray(seen["namespaces"]) ? (seen["namespaces"] as unknown[]) : [];
    checks["ownNamespaces"] = NAMESPACES.every(
      (n, i) =>
        typeof inside[i] === "string" &&
        inside[i].startsWith(`${n}:[`) &&
        inside[i] !== readlinkSync(`/proc/self/ns/${n}`),
    );
    checks["cpuLimited"] = main.cpuLimit === CANARY_LIMITS.cpus;

    // Perl can make a raw system call and Node cannot. It is bound for this run only.
    checks["syscallsDenied"] = false;
    const libraries = engine.librariesOf(PERL);
    if (libraries) {
      engine.extraFiles = [PERL, ...libraries].filter((f) => !toolchain.libraries.includes(f));
      try {
        const calls = await attempt(
          `const r=require("child_process").spawnSync(${JSON.stringify(PERL)},["-e",${JSON.stringify(SYSCALLS)}],{encoding:"utf8"});console.log(r.stdout)`,
          [],
        );
        checks["syscallsDenied"] = calls.stdout.toString("utf8").trim() === "checked 12 bad 0";
      } finally {
        engine.extraFiles = [];
      }
    }

    const hog = await attempt("const a=[];for(;;)a.push(Buffer.alloc(4<<20,1))", []);
    // An outer limit could also kill the hog, so ours is read back as well.
    checks["memoryLimited"] =
      hog.oomKills > 0 &&
      hog.memoryLimit === CANARY_LIMITS.memoryBytes &&
      hog.swapLimit === CANARY_LIMITS.memoryBytes;
    const forks = await attempt(
      `const cp=require("child_process");let failed=0;for(let i=0;i<40;i++){const c=cp.spawn(process.execPath,["-e","setTimeout(()=>{},8000)"],{stdio:"ignore"});c.on("error",()=>failed++)}setTimeout(()=>process.exit(0),500)`,
      [],
    );
    checks["pidsLimited"] = forks.pidLimitHits > 0 && forks.pidsLimit === CANARY_LIMITS.pids;
    const spin = await attempt(
      `require("child_process").spawn(process.execPath,["-e","for(;;);"],{detached:true,stdio:"ignore"}).unref();for(;;);`,
      [],
      { ...CANARY_LIMITS, wallMs: 700 },
    );
    checks["timeoutKillsDescendants"] = spin.stop === "TIMEOUT" && spin.survivors === 0;
    checks["noSurvivors"] = [main, hog, forks].every((r) => r.survivors === 0);
  } catch {
    checks["canaryRan"] = false;
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
  return finish();
}
