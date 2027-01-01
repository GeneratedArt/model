import { createHash } from "node:crypto";
import { isPlainObject, isSafeRelativePath } from "@generatedart/contracts";
import { admit } from "./extract.ts";
import type { Snapshot } from "./snapshot.ts";

export interface ArchivePin {
  readonly id: number;
  readonly repository: string;
  readonly revision: string;
}

const sha = /^[a-f0-9]{40}$/u;

/** Import a bounded, previously authorized Git blob selection. The pin comes from the caller. */
export function importArchive(input: unknown, pin: ArchivePin): Snapshot {
  if (
    !isPlainObject(input) ||
    input["id"] !== pin.id ||
    input["repository"] !== pin.repository ||
    input["revision"] !== pin.revision ||
    !sha.test(pin.revision) ||
    typeof input["at"] !== "string" ||
    !Number.isFinite(Date.parse(input["at"])) ||
    !Array.isArray(input["files"]) ||
    input["files"].length > 4096
  )
    throw new Error("archive identity or shape refused");
  const blobs = new Map<string, Buffer>();
  const paths = new Set<string>();
  let total = 0;
  const entries = input["files"].map((item: unknown) => {
    if (
      !isPlainObject(item) ||
      typeof item["path"] !== "string" ||
      typeof item["blob"] !== "string" ||
      !sha.test(item["blob"]) ||
      typeof item["source"] !== "string" ||
      !item["source"].isWellFormed() ||
      typeof item["size"] !== "number" ||
      !isSafeRelativePath(item["path"]) ||
      paths.has(item["path"]) ||
      !admit(item["path"], item["size"]).admitted
    )
      throw new Error("archive file refused");
    const bytes = Buffer.from(item["source"]);
    total += bytes.byteLength;
    if (
      total > 32 * 1024 * 1024 ||
      bytes.byteLength !== item["size"] ||
      createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex") !==
        item["blob"]
    ) {
      throw new Error("archive blob integrity refused");
    }
    paths.add(item["path"]);
    blobs.set(item["blob"], bytes);
    return { path: item["path"], blob: item["blob"], size: item["size"] };
  });
  return {
    identity: { repositoryId: pin.id, repository: pin.repository },
    revision: pin.revision,
    coverage: "selected",
    committedAt: new Date(input["at"]).toISOString(),
    entries,
    read(ids) {
      return new Map(
        ids.map((id) => {
          const value = blobs.get(id);
          if (value === undefined) throw new Error("blob is outside this revision selection");
          return [id, Buffer.from(value)];
        }),
      );
    },
  };
}
