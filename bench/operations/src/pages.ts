import { posix } from "node:path";

/** Static facts from a pinned repository and an optional independent build inventory. */
export interface PagesFacts {
  readonly cwd: string;
  readonly root: string;
  readonly upload: string;
  readonly basePath: string;
  readonly requiredBasePath: string;
  readonly publishers: number;
  readonly files: Readonly<Record<string, string>>;
  readonly built: readonly string[] | null;
  readonly historicalLog: "available" | "unavailable";
}

const pathUsable = (path: string): boolean =>
  /^(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/u.test(path) &&
  path.split("/").every((part) => part !== ".." && part !== ".");

export function checkPages(facts: PagesFacts): {
  readonly build: "not_proven" | "fixture_consistent";
  readonly reasons: readonly string[];
} {
  const reasons: string[] = [];
  if (
    !(facts.cwd === "." || pathUsable(facts.cwd)) ||
    !(facts.root === "." || pathUsable(facts.root)) ||
    !pathUsable(facts.upload)
  )
    return { build: "not_proven", reasons: ["unsafe_path"] } as const;

  const gemfile = posix.join(facts.cwd, "Gemfile");
  const lock = posix.join(facts.cwd, "Gemfile.lock");
  const config = posix.join(facts.root, "_config.yml");
  if (!Object.hasOwn(facts.files, gemfile)) reasons.push("missing_gemfile");
  else if (!/^\s*gem\s+["']jekyll["']/mu.test(facts.files[gemfile] ?? ""))
    reasons.push("jekyll_undeclared");
  if (!Object.hasOwn(facts.files, lock)) reasons.push("missing_lock");
  if (!Object.hasOwn(facts.files, config)) reasons.push("missing_site_config");
  if (facts.upload !== posix.join(facts.root, "_site")) reasons.push("output_path_mismatch");
  if (facts.basePath !== facts.requiredBasePath) reasons.push("base_path_mismatch");
  if (facts.publishers !== 1) reasons.push("publisher_unresolved");
  if (facts.built === null) reasons.push("build_unobserved");
  else {
    if (facts.built.some((name) => !pathUsable(name))) reasons.push("unsafe_artifact_member");
    if (!facts.built.includes("index.html")) reasons.push("missing_output");
  }
  if (facts.historicalLog === "unavailable") reasons.push("historical_log_unavailable");
  const build = reasons.some((one) => one !== "historical_log_unavailable")
    ? "not_proven"
    : "fixture_consistent";
  return { build, reasons } as const;
}
