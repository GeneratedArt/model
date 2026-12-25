import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Role } from "@generatedart/contracts";
import { digestOf } from "./digest.ts";
import { isWithin, matchesPattern, safeRelativePath } from "./paths.ts";
import { closed, list, str, type Check } from "./shape.ts";

export interface Budget {
  requests: number;
  bytes: number;
  wallMs: number;
}
export interface Rule {
  tools: string[];
  requires?: string[];
}
export interface Principal {
  /** Role in the shared contract records. */
  role: Role;
  maxClassification: string;
  projects: string[];
  budget: Budget;
  allow: Rule[];
}
export interface Flow {
  from: string;
  to: string;
  carries: string;
  denyWhen: string;
  threats: string[];
}
export interface Policy {
  schema: "generatedart.policy/v1";
  version: string;
  default: "deny";
  projects: string[];
  classifications: string[];
  operations: string[];
  neverGranted: string[];
  resourceTypes: string[];
  neverReachable: string[];
  /** Where a lease is enough. Every other path also needs human approval. */
  openPaths: string[];
  /** Exceptions inside the open paths. */
  protectedPaths: string[];
  /** File or directory names that need approval wherever they are. */
  protectedNames: string[];
  tools: Record<string, { operation: string; resourceTypes: string[] }>;
  principals: Record<string, Principal>;
  profiles: Record<string, string>;
  flows: Flow[];
}

export const REQUIREMENTS = [
  "consent",
  "lease",
  "provenance",
  "not-author",
  "reviewed",
  "approval",
  "admission",
  "isolation:container",
  "isolation:vm",
  "gpu-isolation",
] as const;

const TOP = [
  "schema",
  "version",
  "default",
  "projects",
  "classifications",
  "operations",
  "neverGranted",
  "resourceTypes",
  "neverReachable",
  "openPaths",
  "protectedPaths",
  "protectedNames",
  "tools",
  "principals",
  "profiles",
  "flows",
];

/**
 * What the policy file cannot loosen. Adding a tool, or dropping a condition,
 * takes a change to this code and not only to the data file.
 */
const NEVER_GRANTED = [
  "sign",
  "spend",
  "deploy",
  "train",
  "merge",
  "publish-evidence",
  "read-credential",
  "external-inference",
  "change-policy-at-runtime",
];
const NEVER_REACHABLE = ["secret", "wallet", "production-service", "host-socket", "signing-key"];
/** From least to most restricted. The order is what a reader's limit is measured by. */
const CLASSIFICATIONS = ["public", "internal", "private", "restricted"];
const PROTECTED = [
  "security",
  "packages/artwork-sandbox",
  "packages/ci-receipts",
  "packages/contracts",
  "packages/evidence-store",
  "packages/gateway",
  "packages/orchestrator",
  "packages/runner",
];
const PROTECTED_NAMES = [
  ".claude",
  ".github",
  ".npmrc",
  ".pnpmfile.cjs",
  "AGENTS.md",
  "CLAUDE.md",
  "CODEOWNERS",
  "package.json",
];
/**
 * The reviewed `policy.json`. Any edit to that file needs this value changed as
 * well, so a wider grant cannot arrive as a change to data alone.
 */
const REVIEWED_POLICY = "sha256:a1a5ebd8d37fee9fddd1924f0c809955670ce255138d4979db8e2376626ea08e";
/**
 * Files that a lease can cover: source, tests, a README and JSON fixtures. Agents
 * take instructions from many Markdown names, so no other Markdown file is open. Tools
 * read configuration from dotfiles, `*.config.*`, `tsconfig` files, declaration
 * files and nested `node_modules`, so a writer could switch a check off there.
 */
export function isRoutineFile(path: string): boolean {
  const segments = path.split("/");
  const name = segments.at(-1) ?? "";
  return (
    segments.every(
      (s) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s) && s.toLowerCase() !== "node_modules",
    ) &&
    (name === "README.md" || /\.(?:ts|json)$/.test(name)) &&
    !/\.config\.|\.d\..*ts$|\.d\.ts$|^[tj]sconfig/i.test(name)
  );
}
/** Whether a lease alone covers this path. A path that ends in `/` is a directory. */
export function isOpenScope(policy: Policy, path: string): boolean {
  const isDirectory = path.endsWith("/");
  // A directory is judged as if by a file directly inside it.
  const plain = safeRelativePath(isDirectory ? `${path}any.ts` : path);
  if (plain === null) return false;
  const names = policy.protectedNames.map((n) => n.toLowerCase());
  return (
    isRoutineFile(plain) &&
    policy.openPaths.some((p) => matchesPattern(plain, p)) &&
    !policy.protectedPaths.some((p) => isWithin(plain, p, true)) &&
    !plain.split("/").some((s) => names.includes(s.toLowerCase()))
  );
}
const OPEN = /^(?:adapters|bench|packages)\/\*\/(?:src|test)$/;
const FLOOR: Record<
  string,
  readonly [operation: string, types: readonly string[], requires: readonly string[]]
> = {
  "drive.read": ["read", ["drive-document"], ["consent"]],
  "drive.ingest": ["ingest", ["drive-document"], ["consent"]],
  "repo.read": ["read", ["product-repo", "model-repo", "patch"], []],
  "repo.search": ["search", ["product-repo", "model-repo"], []],
  "repo.write": ["write", ["model-repo"], ["lease"]],
  "memory.read": ["read", ["memory"], []],
  "memory.write": ["write", ["memory"], ["consent"]],
  "memory.revoke": ["revoke", ["memory"], []],
  "evidence.read": ["read", ["evidence-store", "ci-artifact"], []],
  "ci.collect": ["collect", ["ci-artifact"], ["provenance"]],
  "dependency.ingest": ["ingest", ["dependency", "model-weights"], ["provenance"]],
  "runner.execute": ["execute", ["engineering-job"], ["isolation:container"]],
  "browser.render": ["render", ["artwork-job"], ["isolation:vm", "admission"]],
  "gpu.render": ["render", ["gpu-job"], ["isolation:vm", "gpu-isolation", "admission"]],
  "review.submit": ["review", ["patch"], ["not-author"]],
  "approval.record": ["approve", ["approval"], ["approval"]],
  "patch.promote": ["promote", ["patch"], ["reviewed", "approval"]],
  "receipt.append": ["append-receipt", ["evidence-store"], []],
  "task.lease": ["lease", ["task"], []],
  "model.invoke": ["infer", ["model"], []],
  "tool.propose": ["propose", ["tool-call"], []],
  "gate.decide": ["decide", ["gate"], ["approval"]],
  "branch.adopt": ["adopt", ["branch"], ["approval"]],
  "runtime.halt": ["halt", ["runtime"], []],
};

const words = list(str(undefined, 100));
const record =
  (check: Check): Check =>
  (v, at) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return `${at}: expected object`;
    for (const value of Object.values(v)) {
      const problem = check(value, `${at}.*`);
      if (problem) return problem;
    }
    return null;
  };
/** Every level is closed, so a misspelt `requires` is an error and not a wider grant. */
const policyShape = closed({
  ...Object.fromEntries(TOP.map((key) => [key, words])),
  schema: str(),
  version: str(),
  default: str(),
  tools: record(closed({ operation: str(), resourceTypes: words })),
  principals: record(
    closed({
      role: str(),
      maxClassification: str(),
      projects: words,
      "budget?": record(() => null),
      allow: list(closed({ tools: words, "requires?": words })),
    }),
  ),
  profiles: record(str()),
  flows: list(closed({ from: str(), to: str(), carries: str(), denyWhen: str(), threats: words })),
});

/** The file as parsed: these fields have their declared type only after the lint. */
type Unchecked = Omit<Policy, "schema" | "default" | "principals"> & {
  schema: string;
  default: string;
  principals: Record<string, Omit<Principal, "budget"> & { budget?: Partial<Budget> }>;
};

/** Structural lint. A policy that could silently widen authority does not load. */
export function lintPolicy(p: Unchecked): string[] {
  const out: string[] = [];
  for (const key of Object.keys(p)) if (!TOP.includes(key)) out.push(`unknown top-level key`);
  for (const key of TOP) if (!Object.hasOwn(p, key)) out.push(`missing ${key}`);
  if (out.length) return out;
  const malformed = policyShape(p, "policy");
  if (malformed) return [malformed];
  const lacks = (have: readonly string[], need: readonly string[], what: string) => {
    for (const item of need) if (!have.includes(item)) out.push(`${what} must include ${item}`);
  };
  lacks(p.neverGranted, NEVER_GRANTED, "neverGranted");
  lacks(p.neverReachable, NEVER_REACHABLE, "neverReachable");
  lacks(p.protectedPaths, PROTECTED, "protectedPaths");
  lacks(p.protectedNames, PROTECTED_NAMES, "protectedNames");
  if (p.classifications.join() !== CLASSIFICATIONS.join()) out.push("classifications are fixed");
  if (!p.openPaths.every((path) => OPEN.test(path))) out.push("openPaths is too wide");
  if (p.schema !== "generatedart.policy/v1") out.push("unsupported schema");
  if (p.default !== "deny") out.push("default must be deny");
  for (const op of p.neverGranted)
    if (p.operations.includes(op)) out.push(`${op} is both grantable and forbidden`);
  for (const r of p.neverReachable)
    if (p.resourceTypes.includes(r)) out.push(`${r} is both reachable and forbidden`);
  for (const [name, tool] of Object.entries(p.tools)) {
    const floor = Object.hasOwn(FLOOR, name) ? FLOOR[name] : undefined;
    if (!floor) out.push(`tool ${name}: not known to the engine`);
    else if (tool.operation !== floor[0] || tool.resourceTypes.some((t) => !floor[1].includes(t)))
      out.push(`tool ${name}: wider than the engine allows`);
    if (!p.operations.includes(tool.operation)) out.push(`tool ${name}: ungrantable operation`);
    if (tool.resourceTypes.length === 0) out.push(`tool ${name}: no resource types`);
    for (const r of tool.resourceTypes)
      if (!p.resourceTypes.includes(r)) out.push(`tool ${name}: unknown resource ${r}`);
  }
  for (const [name, principal] of Object.entries(p.principals)) {
    if (!p.classifications.includes(principal.maxClassification))
      out.push(`${name}: bad classification`);
    if (!["reader", "writer", "runner", "verifier", "owner"].includes(principal.role))
      out.push(`${name}: unknown role`);
    for (const project of principal.projects)
      if (!p.projects.includes(project)) out.push(`${name}: unknown project`);
    for (const k of ["requests", "bytes", "wallMs"] as const) {
      const n = principal.budget?.[k];
      if (n === undefined || !Number.isSafeInteger(n) || n <= 0)
        out.push(`${name}: unbounded ${k}`);
    }
    for (const rule of principal.allow) {
      for (const tool of rule.tools) {
        if (!Object.hasOwn(p.tools, tool)) out.push(`${name}: unknown tool ${tool}`);
        const needs = Object.hasOwn(FLOOR, tool) ? FLOOR[tool]?.[2] : undefined;
        lacks(rule.requires ?? [], needs ?? [], `${name}: ${tool}`);
      }
      for (const r of rule.requires ?? []) {
        if (!(REQUIREMENTS as readonly string[]).includes(r))
          out.push(`${name}: unknown requirement ${r}`);
      }
    }
    const tools = principal.allow.flatMap((r) => r.tools);
    if (new Set(tools).size !== tools.length) out.push(`${name}: a tool appears in two rules`);
    const operations = new Set(tools.map((t) => p.tools[t]?.operation));
    // Separation of duties: nobody both produces and judges.
    const decides = ["approve", "promote", "decide", "adopt"].some((o) => operations.has(o));
    if (tools.includes("repo.write") && (operations.has("review") || decides)) {
      out.push(`${name}: writer may not review or approve`);
    }
    if (operations.has("review") && decides) out.push(`${name}: reviewer may not approve`);
    if (!tools.includes("runtime.halt")) out.push(`${name}: must be able to halt`);
    if (operations.has("execute") && tools.includes("repo.write"))
      out.push(`${name}: writer may not execute`);
  }
  for (const [profile, principal] of Object.entries(p.profiles)) {
    if (!Object.hasOwn(p.principals, principal))
      out.push(`profile ${profile}: unbounded principal`);
  }
  return out;
}

export interface LoadedPolicy {
  policy: Policy;
  digest: string;
}

export function loadPolicy(raw?: string): LoadedPolicy {
  const text =
    raw ?? readFileSync(fileURLToPath(new URL("../policy.json", import.meta.url)), "utf8");
  const policy = JSON.parse(text) as Policy;
  const problems = lintPolicy(policy);
  if (problems.length) throw new Error(`policy rejected: ${problems.join("; ")}`);
  const digest = digestOf(policy);
  if (raw === undefined && digest !== REVIEWED_POLICY)
    throw new Error("policy rejected: policy.json is not the reviewed version");
  return { policy, digest };
}
