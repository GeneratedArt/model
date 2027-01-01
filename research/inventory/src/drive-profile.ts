import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { isPlainObject } from "@generatedart/contracts";
import { RIGHTS_PURPOSES } from "../../../governance/rights/src/index.ts";
import { insideWorkTree, resolvedPrivatePath } from "./private.ts";
import type { Column, InventoryRecipe, PrioritySource } from "./drive-observation.ts";
import { TOPICS, type ResearchBinding } from "./research-rights.ts";

type Json = Record<string, unknown>;
const providerId = /^[A-Za-z0-9_-]{1,128}$/u;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const range = /^([A-Z]{1,3})([1-9][0-9]{0,6}):\1([1-9][0-9]{0,6})$/u;
const bounded = (value: unknown, pattern: RegExp): string => {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("invalid_drive_profile");
  return value;
};

function shape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Json {
  if (
    !isPlainObject(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error("invalid_drive_profile");
  return value;
}

function absolute(value: unknown): string {
  if (
    typeof value !== "string" ||
    !isAbsolute(value) ||
    resolve(value) !== value ||
    value.length > 4096 ||
    value.includes("\0") ||
    resolvedPrivatePath(value) !== value ||
    insideWorkTree(value)
  )
    throw new Error("invalid_drive_private_path");
  return value;
}

/** The token, graph, bindings and recipe remain outside Git and readable only by the operator. */
export function readPrivateText(path: string, limit: number, error: string): string {
  try {
    if (realpathSync(absolute(path)) !== path) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (
        !before.isFile() ||
        before.size > limit ||
        (before.mode & 0o077) !== 0 ||
        before.uid !== process.getuid?.()
      )
        throw new Error();
      const bytes = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const n = readSync(fd, bytes, length, bytes.length - length, null);
        if (n === 0) break;
        length += n;
      }
      const after = fstatSync(fd);
      if (
        length !== before.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(error);
  }
}

export function readPrivateJson(path: string, limit = 2 * 1024 ** 2): unknown {
  try {
    return JSON.parse(readPrivateText(path, limit, "drive_private_input_unavailable")) as unknown;
  } catch {
    throw new Error("drive_private_input_unavailable");
  }
}

export function driveProfile(raw: unknown) {
  const plan = shape(
    raw,
    [
      "version",
      "project",
      "rootId",
      "credentialFile",
      "indexDirectory",
      "journalFile",
      "checkpointDirectory",
      "rightsGraphFile",
      "bindingsFile",
    ],
    ["sharedDriveId", "inventoryRecipeFile", "pdf"],
  );
  if (plan["version"] !== 1 || (plan["pdf"] !== undefined && plan["pdf"] !== "poppler"))
    throw new Error("invalid_drive_profile");
  const indexDirectory = absolute(plan["indexDirectory"]);
  const journalFile = absolute(plan["journalFile"]);
  const checkpointDirectory = absolute(plan["checkpointDirectory"]);
  const locations = [indexDirectory, dirname(journalFile), checkpointDirectory];
  const contains = (a: string, b: string) => {
    const child = relative(a, b);
    return child !== ".." && !child.startsWith("../") && !isAbsolute(child);
  };
  for (const [i, location] of locations.entries()) {
    if (locations.some((other, j) => i !== j && contains(location, other)))
      throw new Error("drive_authority_must_be_separate");
  }
  return {
    project: bounded(plan["project"], identifier),
    rootId: bounded(plan["rootId"], providerId),
    sharedDriveId:
      plan["sharedDriveId"] === undefined ? undefined : bounded(plan["sharedDriveId"], providerId),
    credentialFile: absolute(plan["credentialFile"]),
    rightsGraphFile: absolute(plan["rightsGraphFile"]),
    bindingsFile: absolute(plan["bindingsFile"]),
    recipeFile:
      plan["inventoryRecipeFile"] === undefined ? undefined : absolute(plan["inventoryRecipeFile"]),
    indexDirectory,
    journalFile,
    checkpointDirectory,
    pdf: plan["pdf"] === "poppler",
  };
}

function place(raw: Json) {
  const tab = raw["tab"];
  if (typeof tab !== "string" || tab.length === 0 || tab.length > 200 || !tab.isWellFormed())
    throw new Error("invalid_drive_profile");
  return { fileId: bounded(raw["fileId"], providerId), tab };
}

function column(raw: unknown): Column {
  const value = shape(raw, ["fileId", "tab", "range"]);
  const a1 = bounded(value["range"], range);
  const match = range.exec(a1);
  const rows = Number(match?.[3]) - Number(match?.[2]) + 1;
  if (rows < 1 || rows > 5000) throw new Error("invalid_drive_profile");
  return { ...place(value), range: a1 };
}

function priority(raw: unknown): PrioritySource {
  const value = shape(raw, ["kind", "fileId", "tab"], ["range"]);
  if (value["kind"] === "column")
    return { kind: "column", ...column({ ...place(value), range: value["range"] }) };
  if (value["kind"] === "document" && value["range"] === undefined)
    return { kind: "document", ...place(value) };
  throw new Error("invalid_drive_profile");
}

export function inventoryRecipe(raw: unknown): InventoryRecipe {
  const value = shape(raw, ["catalogue", "aiModels", "priorities", "register"]);
  const priorities = value["priorities"];
  if (!Array.isArray(priorities) || priorities.length !== 2)
    throw new Error("invalid_drive_profile");
  const first = priority(priorities[0]);
  const second = priority(priorities[1]);
  if (JSON.stringify(first) === JSON.stringify(second)) throw new Error("invalid_drive_profile");
  const register =
    value["register"] === null
      ? null
      : shape(value["register"], ["historicalIds"], ["fileIds", "supersededBy"]);
  return {
    catalogue: place(shape(value["catalogue"], ["fileId", "tab"])),
    aiModels: place(shape(value["aiModels"], ["fileId", "tab"])),
    priorities: [first, second],
    register:
      register === null
        ? null
        : {
            historicalIds: column(register["historicalIds"]),
            ...(register["fileIds"] === undefined ? {} : { fileIds: column(register["fileIds"]) }),
            ...(register["supersededBy"] === undefined
              ? {}
              : { supersededBy: column(register["supersededBy"]) }),
          },
  };
}

export function researchBindings(raw: unknown): ResearchBinding[] {
  if (!Array.isArray(raw) || raw.length > 5000) throw new Error("invalid_drive_profile");
  return raw.map((entry) => {
    const value = shape(entry, ["fileId", "revision", "rightsNode", "topic", "decisions"]);
    const topic = TOPICS.find((item) => item === value["topic"]);
    if (topic === undefined) throw new Error("invalid_drive_profile");
    const decisions = shape(value["decisions"], [], RIGHTS_PURPOSES);
    return {
      fileId: bounded(value["fileId"], providerId),
      revision: bounded(value["revision"], identifier),
      rightsNode: bounded(value["rightsNode"], identifier),
      topic,
      decisions: Object.fromEntries(
        Object.entries(decisions).map(([purpose, approval]) => [
          purpose,
          bounded(approval, identifier),
        ]),
      ),
    };
  });
}
