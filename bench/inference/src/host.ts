import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, availableParallelism, platform, totalmem } from "node:os";
import { promisify } from "node:util";

export interface DeviceMemory {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

export interface MemoryReading {
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly swapUsedBytes: number | null;
  /**
   * Memory of each discrete accelerator. Null means there is none. When one exists but cannot
   * be read, the whole reading is null.
   */
  readonly vram: readonly DeviceMemory[] | null;
  /** Whether the accelerator shares system memory, as on Apple silicon. */
  readonly unified: boolean;
}

/**
 * Resolves to null when this host's memory cannot be read reliably. It must not block the
 * event loop, because it runs beside the requests being timed.
 */
export type MemoryProbe = () => Promise<MemoryReading | null>;

export function parseMeminfo(text: string): Omit<MemoryReading, "vram" | "unified"> | null {
  const read = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(text);
    return match?.[1] === undefined ? null : Number(match[1]) * 1024;
  };
  const total = read("MemTotal");
  const available = read("MemAvailable");
  const swapTotal = read("SwapTotal");
  const swapFree = read("SwapFree");
  if (total === null || available === null) return null;
  return {
    usedBytes: total - available,
    availableBytes: available,
    swapUsedBytes: swapTotal === null || swapFree === null ? null : swapTotal - swapFree,
  };
}

/** One line per device, as `nvidia-smi` prints total and used MiB. Null if any line is unusable. */
export function parseVram(text: string): readonly DeviceMemory[] | null {
  const rows = text
    .trim()
    .split("\n")
    .map((row) => row.split(",").map((cell) => (cell.trim() === "" ? NaN : Number(cell))));
  if (rows.some((row) => row.length !== 2 || !row.every(Number.isFinite))) return null;
  return rows.map(([total = NaN, used = NaN]) => ({
    totalBytes: total * 1024 ** 2,
    usedBytes: used * 1024 ** 2,
  }));
}

/** Paths that exist when Linux has a driver for some accelerator, readable here or not. */
const ACCELERATORS = ["/dev/nvidiactl", "/dev/kfd", "/dev/dri", "/proc/driver/nvidia"];

/** Only NVIDIA devices can be read. Any other accelerator is `unreadable`, never absent. */
export async function readVram(
  exists: (path: string) => boolean = existsSync,
  command = "nvidia-smi",
): Promise<readonly DeviceMemory[] | "none" | "unreadable"> {
  try {
    const { stdout } = await promisify(execFile)(
      command,
      ["--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 5000 },
    );
    return parseVram(stdout) ?? "unreadable";
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return missing && !ACCELERATORS.some(exists) ? "none" : "unreadable";
  }
}

/** Null if any part is unreadable, so an accelerator that hides its memory is never overlooked. */
export function combineMemory(
  meminfo: string,
  vram: Awaited<ReturnType<typeof readVram>>,
): MemoryReading | null {
  const memory = parseMeminfo(meminfo);
  if (memory === null || vram === "unreadable") return null;
  return { ...memory, vram: vram === "none" ? null : vram, unified: false };
}

/** Linux only for now. macOS needs a unified-memory reader before it can be qualified. */
export const systemMemory: MemoryProbe = async () => {
  if (platform() !== "linux") return null;
  return combineMemory(readFileSync("/proc/meminfo", "utf8"), await readVram());
};

/** Coarse facts only: no hostname, user, serial number or address. */
export async function describeHost() {
  const vram = await readVram();
  return {
    platform: platform(),
    arch: arch(),
    logicalCpus: availableParallelism(),
    memoryBytes: totalmem(),
    memoryKind: platform() === "darwin" && arch() === "arm64" ? "unified" : "system",
    accelerator: typeof vram === "string" ? vram : "nvidia",
    vramBytes: typeof vram === "string" ? null : vram.map((device) => device.totalBytes),
  } as const;
}
