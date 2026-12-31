import { readdirSync, readFileSync, statSync } from "node:fs";
import { arch, availableParallelism, freemem, platform } from "node:os";

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};

function deviceNodes(): string[] {
  try {
    return readdirSync("/dev").filter(
      (name) => /^nvidia[0-9]+$/u.test(name) && statSync(`/dev/${name}`).isCharacterDevice(),
    );
  } catch {
    return [];
  }
}

function memoryHeadroom(hostPlatform: string): number | null {
  const available = freemem();
  if (!Number.isSafeInteger(available) || available <= 0) return null;
  if (hostPlatform !== "linux") return available;
  const limit = read("/sys/fs/cgroup/memory.max");
  const current = read("/sys/fs/cgroup/memory.current");
  if (limit === null || limit === "max") return available;
  if (current === null || !/^[0-9]+$/u.test(limit) || !/^[0-9]+$/u.test(current)) return null;
  const [cap, used] = [Number(limit), Number(current)];
  return Number.isSafeInteger(cap) && Number.isSafeInteger(used)
    ? Math.max(0, Math.min(available, cap - used))
    : null;
}

export type Detection = "detected" | "not_detected" | "unsupported";

export function acceleratorFacts(
  hostPlatform: string,
  hostArch: string,
  countCudaNodes: number,
): { readonly metal: Detection; readonly cuda: Detection } {
  return {
    metal: hostPlatform === "darwin" && hostArch === "arm64" ? "detected" : "unsupported",
    cuda:
      hostPlatform !== "linux" ? "unsupported" : countCudaNodes > 0 ? "detected" : "not_detected",
  };
}

export function hardware() {
  const hostPlatform = platform();
  const hostArch = arch();
  const count = deviceNodes().length;
  return {
    platform: hostPlatform,
    arch: hostArch,
    logicalCpus: availableParallelism(),
    freeBytes: memoryHeadroom(hostPlatform),
    acceleratorDetection: acceleratorFacts(hostPlatform, hostArch, count),
    engineQualification: {
      mlx: "not_run",
      pytorch: "not_run",
      onnx: "not_run",
      llama_cpp: "not_run",
    },
  } as const;
}
