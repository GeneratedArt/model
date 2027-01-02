import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { SHA256 } from "@generatedart/security-policy";
import { snapshotInput } from "./input.ts";

/** Operator-owned local filesystem closure and independently reviewed content manifest. */
export interface RuntimeBundlePin {
  directory: string;
  digest: string;
}

export interface InstalledBundle {
  directory: string;
  digest: string;
  roots: string[];
}

const limits = { inputBytes: 512 * 1024 * 1024, inputFiles: 12_000 };
const top = ["toolchain", "lib", "lib64", "usr/lib", "usr/lib64"];

function approvedFile(path: string) {
  return top.some((root) => path.startsWith(`${root}/`));
}

/** Describes bytes to an operator. Inspection has no execution side effects. */
export function inspectRuntimeBundle(directory: string): { digest: string; files: number } {
  const info = snapshotInput(directory, null, limits);
  if (!info.files.size || [...info.files].some((file) => !approvedFile(file)))
    throw new Error("RUNTIME_BUNDLE_LAYOUT");
  return { digest: info.digest, files: info.files.size };
}

/** Stage the reviewed bytes into private host state and bind only permitted roots. */
export function installRuntimeBundle(
  stateDir: string,
  pin: RuntimeBundlePin,
  executable: string | null,
): InstalledBundle {
  if (
    !isAbsolute(pin.directory) ||
    !SHA256.test(pin.digest) ||
    isWithin(stateDir, pin.directory) ||
    isWithin(pin.directory, stateDir)
  ) {
    throw new Error("RUNTIME_BUNDLE_PIN");
  }
  const directory = mkdtempSync(join(stateDir, "runtime-"));
  try {
    const { digest, files } = snapshotInput(pin.directory, directory, limits);
    if (digest !== pin.digest) throw new Error("RUNTIME_BUNDLE_DIGEST");
    if (!files.size || [...files].some((file) => !approvedFile(file)))
      throw new Error("RUNTIME_BUNDLE_LAYOUT");
    if (executable !== null && !files.has(executable.slice(1)))
      throw new Error("RUNTIME_BUNDLE_COMMAND_MISSING");
    // Root-owned state stays private. OCI bind mounts grant read/exec inside the job.
    for (const file of files) chmodSync(join(directory, file), 0o555);
    return {
      directory,
      digest,
      roots: top.filter((root) => [...files].some((file) => file.startsWith(`${root}/`))),
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function matchesBundle(bundle: InstalledBundle): boolean {
  try {
    return inspectRuntimeBundle(bundle.directory).digest === bundle.digest;
  } catch {
    return false;
  }
}

/** Detects a source that would contain staging, even through a spelling alias. */
function isWithin(parent: string, child: string): boolean {
  const root = statSync(parent);
  for (let path = child; ; path = dirname(path)) {
    const part = statSync(path);
    if (part.dev === root.dev && part.ino === root.ino) return true;
    if (dirname(path) === path) return false;
  }
}
