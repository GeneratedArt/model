import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, availableParallelism, platform, totalmem } from "node:os";
import { promisify } from "node:util";

export interface MemoryReading {
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly swapUsedBytes: number | null;
  /** Discrete accelerator memory. Null without one, or when it cannot be read. */
  readonly vram: { readonly usedBytes: number; readonly totalBytes: number } | null;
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

/** Total and used memory across NVIDIA devices, or null without a readable one. */
export async function readVram(): Promise<MemoryReading["vram"]> {
  try {
    const { stdout } = await promisify(execFile)(
      "nvidia-smi",
      ["--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 5000 },
    );
    const rows = stdout
      .trim()
      .split("\n")
      .map((row) => row.split(",").map(Number));
    if (rows.some((row) => row.length !== 2 || !row.every(Number.isFinite))) return null;
    const sum = (column: number) => rows.reduce((n, row) => n + (row[column] ?? 0), 0);
    return { totalBytes: sum(0) * 1024 ** 2, usedBytes: sum(1) * 1024 ** 2 };
  } catch {
    return null;
  }
}

/** Linux only for now. macOS needs a unified-memory reader before it can be qualified. */
export const systemMemory: MemoryProbe = async () => {
  if (platform() !== "linux") return null;
  const memory = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
  return memory === null ? null : { ...memory, vram: await readVram(), unified: false };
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
    vramBytes: vram?.totalBytes ?? null,
  } as const;
}
