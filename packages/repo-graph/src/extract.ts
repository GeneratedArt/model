import { isSafeRelativePath } from "@generatedart/contracts";
import { extractMarkdown, extractMarkup } from "./extract-markup.ts";
import {
  extractDeployment,
  extractMigration,
  extractPackageJson,
  extractWorkflow,
  extractWranglerJson,
  extractWranglerToml,
} from "./extract-config.ts";
import { extractSolidity } from "./extract-sol.ts";
import { extractScript } from "./extract-ts.ts";
import { FactSink, type Fact } from "./facts.ts";

/** Bump when any extractor changes. Cached facts from another version are never reused. */
export const EXTRACTOR_VERSION = "repo-graph/3";

export const MAX_BYTES = 400_000;

export type Admission =
  | { readonly admitted: true; readonly language: string }
  | { readonly admitted: false; readonly reason: string };

const LANGUAGES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  astro: "astro",
  html: "jekyll",
  md: "markdown",
  sol: "solidity",
  sql: "sql",
  toml: "toml",
  json: "json",
  jsonc: "json",
  yml: "yaml",
  yaml: "yaml",
  sh: "shell",
};

/** Decides from the path alone whether a blob may be read. Exclusions are reported, not hidden. */
export function admit(path: string, size: number): Admission {
  const no = (reason: string): Admission => ({ admitted: false, reason });
  const base = path.split("/").at(-1) ?? path;
  if (!isSafeRelativePath(path)) return no("path that a citation cannot hold");
  if (/^\.env|\.pem$|\.key$|^id_rsa|\.p12$/i.test(base)) return no("credential-like file name");
  if (/^attached_assets\//.test(path)) return no("pasted logs and prompts");
  if (/(^|\/)(node_modules|_site|dist|out|coverage)\//.test(path))
    return no("generated or installed");
  if (/\.min\.js$|(^|\/)vendor\/.*\.js$/.test(path)) return no("vendored library");
  if (/^site\/assets\/js\//.test(path) && !/(api-status|custom-script)\.js$/.test(path)) {
    return no("vendored library");
  }
  if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|Gemfile\.lock)$/.test(path)) return no("lockfile");
  const language = LANGUAGES[base.includes(".") ? (base.split(".").at(-1) ?? "") : ""];
  if (language === undefined) return no("binary or unsupported type");
  if (size > MAX_BYTES) return no("larger than the per-file limit");
  return { admitted: true, language };
}

const SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|\bsk_live_[A-Za-z0-9]{16,}|\beyJ[\w-]{20,}\.[\w-]{20,}\.[\w-]{10,}/;

export function looksSecret(source: string): boolean {
  return SECRET.test(source);
}

/** A file that cannot be read becomes a `parse_error` fact, so it cannot stop the whole index. */
export function extract(path: string, text: string): Fact[] {
  const sink = new FactSink();
  try {
    extractInto(sink, path, text.replace(/^\uFEFF/, ""));
  } catch {
    sink.add("parse_error", path, 1, 1, null, {
      message: "the file could not be parsed",
      count: 1,
    });
  }
  return [...sink.facts];
}

function extractInto(sink: FactSink, path: string, source: string): void {
  const base = path.split("/").at(-1) ?? path;
  if (/^wrangler\.toml$/.test(base)) extractWranglerToml(source, sink);
  else if (/^wrangler\.jsonc?$/.test(base)) extractWranglerJson(path, source, sink);
  else if (base === "package.json") extractPackageJson(path, source, sink);
  else if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) extractWorkflow(source, sink);
  else if (/(^|\/)deployments\/\d+\.json$/.test(path)) extractDeployment(source, sink);
  else if (path.endsWith(".sql")) extractMigration(source, sink);
  else if (path.endsWith(".sol")) extractSolidity(path, source, sink);
  else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(path)) extractScript(path, source, sink);
  else if (/\.(astro|html)$/.test(path)) extractMarkup(path, source, sink);
  else if (path.endsWith(".md")) {
    extractMarkup(path, source, sink);
    extractMarkdown(source, sink);
  }
}
