import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Role } from "@generatedart/contracts";
import { digestOf } from "./digest.ts";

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
  protectedPaths: string[];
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
  "protectedPaths",
  "tools",
  "principals",
  "profiles",
  "flows",
];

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
  if (p.schema !== "generatedart.policy/v1") out.push("unsupported schema");
  if (p.default !== "deny") out.push("default must be deny");
  for (const op of p.neverGranted)
    if (p.operations.includes(op)) out.push(`${op} is both grantable and forbidden`);
  for (const r of p.neverReachable)
    if (p.resourceTypes.includes(r)) out.push(`${r} is both reachable and forbidden`);
  for (const [name, tool] of Object.entries(p.tools)) {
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
      for (const tool of rule.tools)
        if (!Object.hasOwn(p.tools, tool)) out.push(`${name}: unknown tool ${tool}`);
      for (const r of rule.requires ?? []) {
        if (!(REQUIREMENTS as readonly string[]).includes(r))
          out.push(`${name}: unknown requirement ${r}`);
      }
    }
    const tools = principal.allow.flatMap((r) => r.tools);
    if (new Set(tools).size !== tools.length) out.push(`${name}: a tool appears in two rules`);
    const operations = new Set(tools.map((t) => p.tools[t]?.operation));
    // Separation of duties: nobody both produces and judges.
    if (
      tools.includes("repo.write") &&
      (operations.has("review") || operations.has("approve") || operations.has("promote"))
    ) {
      out.push(`${name}: writer may not review or approve`);
    }
    if (operations.has("review") && operations.has("approve"))
      out.push(`${name}: reviewer may not approve`);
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
  return { policy, digest: digestOf(policy) };
}
