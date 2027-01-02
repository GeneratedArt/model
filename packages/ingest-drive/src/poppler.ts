import { spawn } from "node:child_process";
import type { PdfExtractor } from "./google.ts";
import { DriveError } from "./provider.ts";

const MiB = 1024 * 1024;
const MAX_OUTPUT = 4 * MiB;
const command = [
  "--unshare-all",
  "--disable-userns",
  "--new-session",
  "--die-with-parent",
  "--cap-drop",
  "ALL",
  "--ro-bind",
  "/usr",
  "/usr",
  "--ro-bind-try",
  "/lib",
  "/lib",
  "--ro-bind-try",
  "/lib64",
  "/lib64",
  "--ro-bind-try",
  "/etc/fonts",
  "/etc/fonts",
  "--dev",
  "/dev",
  "--tmpfs",
  "/tmp",
  "--chdir",
  "/tmp",
  "--",
  "/usr/bin/prlimit",
  "--as=536870912",
  "--cpu=10",
  "--fsize=4194304",
  "--nofile=64",
  "--core=0",
  "--",
  "/usr/bin/pdftotext",
  "-enc",
  "UTF-8",
  "-",
  "-",
];

/** Poppler emits a form-feed after each page. Preserve empty pages for citation numbering. */
export function popplerPages(bytes: Uint8Array): readonly string[] {
  try {
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_OUTPUT) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.endsWith("\f")) throw new Error();
    const pages = text.slice(0, -1).split("\f");
    if (pages.length > 500) throw new Error();
    return pages;
  } catch {
    throw new DriveError("unexpected_response");
  }
}

/** Opt-in Linux Poppler profile. An unavailable namespace never falls back to a host process. */
export function offlinePoppler(): PdfExtractor {
  return {
    async extract(bytes) {
      if (process.platform !== "linux") throw new DriveError("unavailable");
      if (
        bytes.byteLength > 8 * MiB ||
        !Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from("%PDF-"))
      )
        throw new DriveError("unexpected_response");
      const output = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn("/usr/bin/bwrap", command, {
          env: { LANG: "C.UTF-8" },
          stdio: ["pipe", "pipe", "ignore"],
        });
        const chunks: Buffer[] = [];
        let length = 0;
        let ended = false;
        const stop = () => {
          ended = true;
          child.kill("SIGKILL");
        };
        const timer = setTimeout(stop, 15_000);
        child.stdin.on("error", stop);
        child.stdout.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > MAX_OUTPUT) stop();
          else if (!ended) chunks.push(chunk);
        });
        child.on("error", () => {
          ended = true;
        });
        child.once("close", (status) => {
          clearTimeout(timer);
          if (ended || status !== 0) reject(new DriveError("unavailable"));
          else resolve(Buffer.concat(chunks));
        });
        child.stdin.end(bytes);
      });
      return popplerPages(output);
    },
  };
}
