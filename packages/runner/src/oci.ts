import type { Limits } from "./types.ts";

export const CONTAINER_UID = 1000;
const ID_RANGE = 65536;

/**
 * Calls that change namespaces, mounts, kernel state or other processes. This
 * is a deny list on top of zero capabilities, no_new_privs and namespaces. It
 * is not a minimal allow list, so kernel attack surface remains.
 */
const DENIED_SYSCALLS = [
  "acct",
  "add_key",
  "bpf",
  "chroot",
  "clock_adjtime",
  "clock_settime",
  "create_module",
  "delete_module",
  "fanotify_init",
  "finit_module",
  "fsconfig",
  "fsmount",
  "fsopen",
  "fspick",
  "init_module",
  "io_uring_enter",
  "io_uring_register",
  "io_uring_setup",
  "ioperm",
  "iopl",
  "kcmp",
  "kexec_file_load",
  "kexec_load",
  "keyctl",
  "lookup_dcookie",
  "mount",
  "mount_setattr",
  "move_mount",
  "move_pages",
  "name_to_handle_at",
  "nfsservctl",
  "open_by_handle_at",
  "open_tree",
  "perf_event_open",
  "personality",
  "pivot_root",
  "process_vm_readv",
  "process_vm_writev",
  "ptrace",
  "quotactl",
  "quotactl_fd",
  "reboot",
  "request_key",
  "setdomainname",
  "sethostname",
  "setns",
  "settimeofday",
  "swapoff",
  "swapon",
  "syslog",
  "umount",
  "umount2",
  "unshare",
  "uselib",
  "userfaultfd",
  "vhangup",
];
/** Unix, IPv4, IPv6 and netlink. Others, such as vsock, can reach past the network namespace. */
const SOCKET_FAMILIES = [1, 2, 10, 16];
const NEW_NAMESPACES = 0x7e020080; // CLONE_NEW{TIME,NS,CGROUP,UTS,IPC,USER,PID,NET}

export interface SpecInput {
  rootfs: string;
  input: string;
  output: string;
  toolchain: string;
  libraries: readonly string[];
  argv: readonly string[];
  limits: Limits;
  hostIdBase: number;
  cgroup: string;
  native?: {
    executable: string;
    directory: string;
    roots: string[];
    executeInput: boolean;
  };
}

export function ociSpec(s: SpecInput): object {
  const ro = ["bind", "ro", "nosuid", "nodev"];
  const native = s.native;
  const ids = [{ containerID: 0, hostID: s.hostIdBase, size: ID_RANGE }];
  // The tmpfs sizes are the real bounds; this only stops one absurd file early.
  const fileLimit = 2 * Math.max(s.limits.outputBytes, s.limits.scratchBytes);
  const none = { bounding: [], effective: [], permitted: [], inheritable: [], ambient: [] };
  return {
    ociVersion: "1.0.2",
    hostname: "runner",
    root: { path: s.rootfs, readonly: true },
    process: {
      terminal: false,
      user: { uid: CONTAINER_UID, gid: CONTAINER_UID },
      cwd: "/input",
      args: [s.native?.executable ?? "/toolchain/node", ...s.argv],
      // Written out in full. Nothing is inherited from the host environment.
      env: [
        s.native ? "PATH=/toolchain/bin:/toolchain" : "PATH=/toolchain",
        "HOME=/scratch",
        "TMPDIR=/scratch",
        "OUTPUT_DIR=/output",
        "LANG=C.UTF-8",
        "TZ=UTC",
      ],
      capabilities: none,
      noNewPrivileges: true,
      oomScoreAdj: 1000,
      rlimits: [
        { type: "RLIMIT_CORE", hard: 0, soft: 0 },
        { type: "RLIMIT_NOFILE", hard: 1024, soft: 1024 },
        { type: "RLIMIT_FSIZE", hard: fileLimit, soft: fileLimit },
      ],
    },
    mounts: [
      {
        destination: "/proc",
        type: "proc",
        source: "proc",
        options: ["nosuid", "noexec", "nodev"],
      },
      {
        destination: "/dev",
        type: "tmpfs",
        source: "tmpfs",
        options: ["nosuid", "noexec", "strictatime", "mode=755", "size=64k"],
      },
      {
        destination: "/scratch",
        type: "tmpfs",
        source: "tmpfs",
        options: [
          "nosuid",
          "nodev",
          "noexec",
          "mode=700",
          `uid=${CONTAINER_UID}`,
          `gid=${CONTAINER_UID}`,
          `size=${s.limits.scratchBytes}`,
          "nr_inodes=4096",
        ],
      },
      {
        destination: "/input",
        type: "bind",
        source: s.input,
        options: s.native?.executeInput ? ro : [...ro, "noexec"],
      },
      {
        destination: "/output",
        type: "bind",
        source: s.output,
        options: ["bind", "rw", "nosuid", "nodev", "noexec"],
      },
      ...(native
        ? native.roots.map((root) => ({
            destination: `/${root}`,
            type: "bind",
            source: `${native.directory}/${root}`,
            options: ro,
          }))
        : [{ destination: "/toolchain/node", type: "bind", source: s.toolchain, options: ro }]),
      ...s.libraries.map((path) => ({
        destination: path,
        type: "bind",
        source: path,
        options: ro,
      })),
    ],
    linux: {
      cgroupsPath: s.cgroup,
      namespaces: ["pid", "network", "ipc", "uts", "mount", "user", "cgroup"].map((type) => ({
        type,
      })),
      uidMappings: ids,
      gidMappings: ids,
      resources: {
        devices: [{ allow: false, access: "rwm" }],
        memory: { limit: s.limits.memoryBytes, swap: s.limits.memoryBytes },
        pids: { limit: s.limits.pids },
        cpu: { period: 100000, quota: Math.round(s.limits.cpus * 100000) },
      },
      seccomp: {
        defaultAction: "SCMP_ACT_ALLOW",
        architectures: ["SCMP_ARCH_X86_64"],
        syscalls: [
          { names: DENIED_SYSCALLS, action: "SCMP_ACT_ERRNO", errnoRet: 1 },
          { names: ["clone"], action: "SCMP_ACT_ERRNO", errnoRet: 1, args: namespaceFlagRules() },
          {
            names: ["socket", "socketpair"],
            action: "SCMP_ACT_ERRNO",
            errnoRet: 1,
            args: otherFamilyRules(),
          },
          // clone3 hides its flags in memory, so libc is told to fall back to clone.
          { names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
        ],
      },
      maskedPaths: [
        "/proc/acpi",
        "/proc/asound",
        "/proc/kcore",
        "/proc/keys",
        "/proc/latency_stats",
        "/proc/timer_list",
        "/proc/timer_stats",
        "/proc/sched_debug",
        "/proc/scsi",
        "/proc/interrupts",
      ],
      readonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
    },
  };
}

/** Every family below the highest allowed one that is not on the list, and all above it. */
function otherFamilyRules(): object[] {
  const last = Math.max(...SOCKET_FAMILIES);
  return [
    { index: 0, value: last, op: "SCMP_CMP_GT" },
    ...Array.from({ length: last }, (_, value) => value)
      .filter((value) => !SOCKET_FAMILIES.includes(value))
      .map((value) => ({ index: 0, value, op: "SCMP_CMP_EQ" })),
  ];
}

/** One masked comparison per flag; runc joins rules on the same argument with OR. */
function namespaceFlagRules(): object[] {
  const rules: object[] = [];
  for (let bit = 0; bit < 31; bit++) {
    const flag = 2 ** bit;
    if ((NEW_NAMESPACES & flag) !== 0)
      rules.push({ index: 0, value: flag, valueTwo: flag, op: "SCMP_CMP_MASKED_EQ" });
  }
  return rules;
}

/** Stable description of the kernel policy used to compute approvals. */
export function ociPolicy(limits: Limits, executable?: string | null): object {
  return ociSpec({
    rootfs: "/rootfs",
    input: "/input",
    output: "/output",
    toolchain: "/runtime/node",
    libraries: [],
    argv: [],
    limits,
    hostIdBase: 1_000_000,
    cgroup: "gart-review",
    ...(executable === undefined
      ? {}
      : {
          native: {
            executable: executable ?? "/input/kernel",
            directory: "/runtime",
            roots: ["toolchain", "lib", "lib64", "usr/lib", "usr/lib64"],
            executeInput: executable === null,
          },
        }),
  });
}
