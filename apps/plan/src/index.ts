import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { topologicalOrder } from "../../../packages/orchestrator/src/graph.ts";
import { scopesOverlap } from "../../../packages/orchestrator/src/scope.ts";
import { IDENTIFIER, isPatchPath, REVISION } from "../../review/src/index.ts";

interface Citation {
  repository: "GeneratedArt/model" | "GeneratedArt/website" | "GeneratedArt/platform";
  revision: string;
  path: string;
  firstLine: number;
  lastLine: number;
}
interface PlanTask {
  id: string;
  dependsOn: readonly string[];
  paths: readonly string[];
  counterpart: "frontend" | "worker" | "migration" | "dependency";
  checks: readonly string[];
  effortHours: readonly [number, number];
  risk: "low" | "elevated";
}
export interface PlanRequest {
  schema: string;
  destination: string;
  base: string;
  key: string;
  limits?: { maxAttempts: number; wallMs: number };
  citations: readonly Citation[];
  tasks: readonly PlanTask[];
}
export interface PlanningContext {
  currentBase: string;
  issues: readonly { key: string; number: number; revision: string }[];
  owners: ReadonlyMap<string, string>;
  activePaths: readonly string[];
  revisions: Readonly<Record<Citation["repository"], string>>;
}
export function proposePlan(request: PlanRequest, context: PlanningContext) {
  const stop = (reason: string) => ({ status: "blocked", reason }) as const;
  if (
    request.schema !== "generatedart.plan-request/v1" ||
    request.destination !== "GeneratedArt/model" ||
    !IDENTIFIER.test(request.key) ||
    !REVISION.test(request.base) ||
    request.base !== context.currentBase
  )
    return stop("scope-or-base");
  if (
    request.limits !== undefined &&
    (!Number.isSafeInteger(request.limits.maxAttempts) ||
      request.limits.maxAttempts < 1 ||
      request.limits.maxAttempts > 8 ||
      !Number.isSafeInteger(request.limits.wallMs) ||
      request.limits.wallMs < 100 ||
      request.limits.wallMs > 300_000)
  )
    return stop("task-bound");
  const matches = context.issues.filter(({ key }) => key === request.key);
  if (matches.length > 1) return stop("ambiguous-existing-issue");
  if (matches[0])
    return {
      status: "duplicate",
      issue: matches[0].number,
      issueRevision: matches[0].revision,
    } as const;

  if (
    request.citations.length < 1 ||
    request.citations.length > 40 ||
    request.citations.some(
      (citation) =>
        !Object.hasOwn(context.revisions, citation.repository) ||
        !REVISION.test(citation.revision) ||
        citation.revision !== context.revisions[citation.repository] ||
        !isPatchPath(citation.path) ||
        !Number.isSafeInteger(citation.firstLine) ||
        !Number.isSafeInteger(citation.lastLine) ||
        citation.firstLine < 1 ||
        citation.lastLine < citation.firstLine,
    )
  )
    return stop("citation-required");

  if (request.tasks.length < 1 || request.tasks.length > 1000) return stop("task-limit");
  const tasks = new Map(request.tasks.map((task) => [task.id, task.dependsOn]));
  if (tasks.size !== request.tasks.length) return stop("duplicate-task");
  const owners = new Map<string, string>();
  let edges = 0;
  for (const task of request.tasks) {
    edges += task.dependsOn.length;
    const [low, high] = task.effortHours;
    if (
      !IDENTIFIER.test(task.id) ||
      edges > 8000 ||
      new Set(task.dependsOn).size !== task.dependsOn.length ||
      task.paths.length < 1 ||
      task.paths.length > 20 ||
      task.checks.length < 1 ||
      task.checks.length > 16 ||
      !task.checks.every((check) => IDENTIFIER.test(check)) ||
      !["frontend", "worker", "migration", "dependency"].includes(task.counterpart) ||
      !["low", "elevated"].includes(task.risk) ||
      !Number.isSafeInteger(low) ||
      !Number.isSafeInteger(high) ||
      low < 1 ||
      high < low ||
      high > 160
    )
      return stop("task-bound");
    for (const path of task.paths) {
      if (!isPatchPath(path) || scopesOverlap(context.activePaths, [path]))
        return stop("scope-contended");
      const owner = context.owners.get(path);
      if (!owner || !IDENTIFIER.test(owner)) return stop("owner-required");
      owners.set(path, owner);
    }
  }
  let order;
  try {
    order = topologicalOrder(tasks);
  } catch {
    return stop("dependency-order");
  }
  const inventory = structuredDigest("plan-inventory/v1", {
    issues: [...context.issues].sort((a, b) => a.number - b.number),
    owners: [...owners.entries()].sort(),
    revisions: context.revisions,
  });
  const draft = structuredDigest("engineering-plan/v1", { request, order, inventory });
  return { status: "draft", order, inventory, draft, edges, evidenceClass: "synthetic" } as const;
}

/** A human can decide on a current proposal. This interface cannot publish it. */
export function mayHandOffPlan(
  planned: ReturnType<typeof proposePlan>,
  current: ReturnType<typeof proposePlan>,
  decision: { draft: string; reviewer: string; writer: string; approved: boolean } | null,
) {
  return (
    planned.status === "draft" &&
    current.status === "draft" &&
    decision?.approved === true &&
    IDENTIFIER.test(decision.reviewer) &&
    IDENTIFIER.test(decision.writer) &&
    decision.reviewer !== decision.writer &&
    planned.draft === decision.draft &&
    current.draft === decision.draft
  );
}
