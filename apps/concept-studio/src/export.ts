import { closeSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDataDir, openPrivateFile } from "../../../packages/evidence-store/src/data-dir.ts";
import { type Bundle, RetainedSelection } from "./index.ts";
import { evidencePackage } from "./lifecycle.ts";

/** Export only after an artist confirms the exact fixture receipt. Never overwrite an existing export. */
export function saveStudioBundle(bundle: Bundle, confirmedDigest: string, privateRoot: string) {
  const retained = new RetainedSelection();
  if (!retained.choose(bundle, confirmedDigest)) throw new Error("unapproved_evidence");
  const evidence = evidencePackage(bundle, retained);
  const target = mkdtempSync(join(openDataDir(privateRoot), "studio-bundle-"));
  try {
    for (const [file, bytes] of [
      ...Object.entries(evidence.artifacts),
      [
        "evidence.json",
        `${JSON.stringify({ ...evidence.record, digest: evidence.digest }, null, 2)}\n`,
      ] as const,
    ]) {
      const fd = openPrivateFile(join(target, file), "wx");
      try {
        writeFileSync(fd, bytes);
      } finally {
        closeSync(fd);
      }
    }
    return { localDirectory: target, digest: evidence.digest };
  } catch {
    rmSync(target, { recursive: true, force: true });
    throw new Error("studio_export_failed");
  } finally {
    retained.forget();
  }
}
