import type { Profile } from "./types.ts";

interface NativeProfile extends Profile {
  executable: string | null;
  entry: string;
  trailingArguments: string[];
}

const limits = {
  wallMs: 30_000,
  memoryBytes: 512 * 1024 * 1024,
  pids: 48,
  cpus: 1,
  stdioBytes: 1024 * 1024,
  scratchBytes: 64 * 1024 * 1024,
  outputBytes: 16 * 1024 * 1024,
  inputBytes: 16 * 1024 * 1024,
  inputFiles: 500,
};

export const NATIVE_PROFILES: Readonly<Record<string, NativeProfile>> = Object.freeze({
  "python-script": native("python-script", "/toolchain/bin/python3", "main.py", ["-I", "-S", "-B"]),
  "rust-build": native(
    "rust-build",
    "/toolchain/bin/rustc",
    "main.rs",
    [
      "--edition=2021",
      "--crate-name",
      "study",
      "--crate-type=bin",
      "--emit=link",
      "-o",
      "/output/kernel",
    ],
    [],
    { ...limits, wallMs: 60_000, memoryBytes: 1024 * 1024 * 1024 },
  ),
  "rust-kernel": native("rust-kernel", null, "kernel", []),
  "shader-validator": native("shader-validator", "/toolchain/bin/glslangValidator", "main.frag", [
    "-V",
    "-S",
    "frag",
    "-o",
    "/output/shader.spv",
  ]),
  "media-offline": native(
    "media-offline",
    "/toolchain/bin/ffmpeg",
    "input.wav",
    ["-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", "wav", "-i"],
    [
      "-map",
      "0:a:0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-t",
      "30",
      "-c:a",
      "pcm_s16le",
      "-f",
      "wav",
      "/output/audio.wav",
    ],
  ),
});

function native(
  toolchain: string,
  executable: string | null,
  entry: string,
  args: string[],
  trailingArguments: string[] = [],
  budget = limits,
): NativeProfile {
  Object.freeze(args);
  Object.freeze(trailingArguments);
  return Object.freeze({
    toolchain,
    executable,
    entry,
    arguments: args,
    trailingArguments,
    maxEntries: 1,
    limits: Object.freeze({ ...budget }),
  });
}

/** Admits only the ELF class and architecture this runner supports. */
export function isX64Kernel(data: Buffer): boolean {
  if (
    data.length < 64 ||
    data.readUInt32BE(0) !== 0x7f454c46 ||
    data[4] !== 2 ||
    data[5] !== 1 ||
    data[6] !== 1 ||
    data.readUInt16LE(18) !== 62 ||
    data.readUInt32LE(20) !== 1 ||
    data.readUInt16LE(52) !== 64
  )
    return false;
  return [2, 3].includes(data.readUInt16LE(16));
}
