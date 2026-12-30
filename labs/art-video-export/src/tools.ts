import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface ToolPin {
  readonly path: string;
  readonly digest: string;
}
export interface MediaToolPins {
  readonly profile: string;
  readonly encoder: ToolPin;
  readonly probe: ToolPin;
}
export async function fileDigest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return `sha256:${hash.digest("hex")}`;
}
interface Invocation {
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly cap: number;
  readonly input?: Iterable<Buffer>;
  readonly consume?: (data: Buffer) => void;
}
async function run(path: string, args: readonly string[], job: Invocation) {
  job.signal.throwIfAborted();
  const child = spawn(path, args, {
    cwd: job.cwd,
    env: { LANG: "C", TZ: "UTC", PATH: "/usr/bin:/bin" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  const state = { failed: false };
  const abort = () => {
    child.kill("SIGKILL");
  };
  job.signal.addEventListener("abort", abort, { once: true });
  child.stderr.resume();
  child.stdout.on("data", (data: Buffer) => {
    bytes += data.length;
    if (state.failed || bytes > job.cap) {
      state.failed = true;
      abort();
      return;
    }
    try {
      if (job.consume) job.consume(data);
      else chunks.push(data);
    } catch {
      state.failed = true;
      abort();
    }
  });
  const result = new Promise<number | null>((resolve) => {
    child.once("error", () => {
      state.failed = true;
    });
    child.once("close", resolve);
  });
  const input = pipeline(Readable.from(job.input ?? []), child.stdin).catch(() => {
    state.failed = true;
    abort();
  });
  let code: number | null;
  try {
    [code] = await Promise.all([result, input]);
  } finally {
    job.signal.removeEventListener("abort", abort);
  }
  job.signal.throwIfAborted();
  if (code !== 0 || state.failed) throw new Error("media_tool_failed");
  return Buffer.concat(chunks).toString("utf8");
}

export async function admitTools(
  pins: MediaToolPins,
  approved: (pins: MediaToolPins) => boolean,
  cwd: string,
  signal: AbortSignal,
) {
  const snapshot = structuredClone(pins);
  if (!/^[a-z][a-z0-9-]{0,47}$/u.test(snapshot.profile) || !approved(snapshot))
    throw new Error("media_profile_unqualified");
  const resolve = async (pin: ToolPin) => {
    if (!isAbsolute(pin.path) || !/^sha256:[a-f0-9]{64}$/u.test(pin.digest))
      throw new Error("invalid_media_tool_pin");
    const path = await realpath(pin.path);
    if (!(await stat(path)).isFile() || (await fileDigest(path)) !== pin.digest)
      throw new Error("media_tool_mismatch");
    return path;
  };
  const [encoder, probe] = await Promise.all([resolve(snapshot.encoder), resolve(snapshot.probe)]);
  const version = await run(encoder, ["-version"], { cwd, signal, cap: 16384 });
  const probeVersion = await run(probe, ["-version"], { cwd, signal, cap: 16384 });
  const available = await run(encoder, ["-hide_banner", "-encoders"], {
    cwd,
    signal,
    cap: 128 * 1024,
  });
  if (
    !available.split("\n").some((line) => /^\s*V[.A-Z]{5}\s+ffv1\s/u.test(line)) ||
    !available.split("\n").some((line) => /^\s*A[.A-Z]{5}\s+pcm_s16le\s/u.test(line))
  )
    throw new Error("required_codec_unavailable");
  return {
    pins: snapshot,
    version: version.split("\n")[0],
    probeVersion: probeVersion.split("\n")[0],
    encode: (args: readonly string[], job: Invocation) => run(encoder, args, job),
    probe: (args: readonly string[], job: Invocation) => run(probe, args, job),
  };
}
