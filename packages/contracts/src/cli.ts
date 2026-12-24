#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ContractError } from "./errors.ts";
import type { SourceRef } from "./generated/records.ts";
import { JsonlError, parseJsonl } from "./jsonl.ts";
import { resolveEvidence } from "./resolve.ts";

const USAGE =
  "Usage: contracts validate [file.jsonl ...]\nWith no files, validates the golden examples.";

/** Validates JSONL files as one evidence set and resolves claims within it. Offline. */
export function validateFiles(files: readonly string[]): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  const records = files.flatMap((file) => {
    try {
      const parsed = parseJsonl(readFileSync(file));
      lines.push(`ok    ${file} (${parsed.length} records)`);
      if (parsed.length === 0) {
        ok = false;
        lines.push(`FAIL  ${file}: no records`);
      }
      return parsed;
    } catch (error) {
      ok = false;
      const reason =
        error instanceof JsonlError ? error.message : error instanceof Error ? error.name : "error";
      lines.push(`FAIL  ${file}: ${reason}`);
      return [];
    }
  });
  // An ID belongs to its project. Another project's source is kept to name that mistake.
  const sources = new Map<string, SourceRef>();
  const anywhere = new Map<string, SourceRef>();
  for (const record of records) {
    if (record.schema !== "SourceRef") continue;
    anywhere.set(record.id, record);
    const key = `${record.project}/${record.id}`;
    const other = sources.get(key);
    // The newest version is current, whatever order the lines are in.
    if (other === undefined || other.createdAt < record.createdAt) sources.set(key, record);
    else if (other.createdAt === record.createdAt && other.digest !== record.digest) {
      ok = false;
      lines.push(`FAIL  ${record.id}: two versions have the same createdAt`);
    }
  }
  for (const record of records) {
    if (record.schema !== "Claim") continue;
    try {
      resolveEvidence(record, (id) => sources.get(`${record.project}/${id}`) ?? anywhere.get(id));
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      ok = false;
      lines.push(`FAIL  ${record.id}: ${error.message}`);
    }
  }
  return { ok, lines };
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "validate") {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    const golden = fileURLToPath(new URL("../fixtures/valid/golden.jsonl", import.meta.url));
    const { ok, lines } = validateFiles(args.length > 0 ? args : [golden]);
    console.log(lines.join("\n"));
    process.exitCode = ok ? 0 : 1;
  }
}
