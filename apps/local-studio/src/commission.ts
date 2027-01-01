import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  GatewayError,
  type GatewayRequest,
  type GatewayResult,
} from "../../../packages/gateway/src/index.ts";
import { PALETTE_TOOL } from "./proposal.ts";

export const COMMISSION_TASKS = ["text", "creative", "repository"] as const;
export type CommissionTask = (typeof COMMISSION_TASKS)[number] | "palette";

const brief = "A quiet astronomical atlas with a dark background, pale stars and a copper accent.";
const root = fileURLToPath(new URL("../../..", import.meta.url));
const path = "packages/gateway/src/types.ts";

export function repositoryTask() {
  const git = (args: string[]) =>
    spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 128 * 1024,
    });
  const head = git(["rev-parse", "HEAD"]);
  if (head.status !== 0)
    throw new GatewayError("model_unavailable", "repository_revision_unavailable");
  const revision = head.stdout.trim();
  if (!/^[a-f0-9]{40}$/u.test(revision))
    throw new GatewayError("model_unavailable", "repository_revision_unavailable");
  const source = git(["show", `${revision}:${path}`]);
  if (source.status !== 0)
    throw new GatewayError("model_unavailable", "repository_evidence_unavailable");
  const lines = source.stdout.split("\n");
  const row = lines.findIndex((line) => /^\s*vision: \["inspect_image"\],$/u.test(line));
  const evidence = lines[row];
  if (evidence === undefined)
    throw new GatewayError("model_unavailable", "repository_evidence_unavailable");
  return {
    message: [
      `Repository source at ${path}:${row + 1}:`,
      evidence,
      "Which operation does the vision route allow? Reply with the operation name only.",
    ].join("\n"),
    citation: {
      repository: "GeneratedArt/model",
      revision,
      path,
      line: row + 1,
      digest: `sha256:${createHash("sha256").update(evidence).digest("hex")}`,
    },
  };
}

export function prepareTask(
  task: CommissionTask,
  approval: {
    project: string;
    routes: readonly GatewayRequest["route"][];
    contextTokens: number;
    maxOutputTokens: number;
    wallMs: number;
    toolCalling: string;
  },
  explicit = true,
): { request: GatewayRequest; citation: ReturnType<typeof repositoryTask>["citation"] | null } {
  const route =
    task === "repository"
      ? "code"
      : task === "text"
        ? explicit
          ? "reasoning"
          : approval.routes[0]
        : "creative_code";
  if (!route || !approval.routes.includes(route))
    throw new GatewayError("no_route", "task_route_unapproved");
  if (task === "palette" && approval.toolCalling !== "palette-json")
    throw new GatewayError("policy_denied", "palette_proposals_unapproved");
  const repository = task === "repository" ? repositoryTask() : null;
  const content =
    repository?.message ??
    (task === "text"
      ? "In one short sentence, describe how circles can form a repeating pattern."
      : task === "creative"
        ? "Write one simple JavaScript expression for the x-coordinate of a point on a circle, using centerX, radius and angle. Include a short explanation."
        : brief);
  const messages = [{ role: "user", content }] as const;
  const input =
    task === "palette"
      ? { operation: "propose_tool" as const, messages, tools: [PALETTE_TOOL.name] }
      : { operation: "generate" as const, messages };
  return {
    request: {
      project: approval.project,
      principal: { id: "operator", role: "reader" },
      classification: "public",
      purpose: "local-inference",
      route,
      input,
      contextLimit: approval.contextTokens,
      deadlineMs: approval.wallMs,
      budget: { maxAttempts: 1, maxOutputTokens: Math.min(64, approval.maxOutputTokens) },
    },
    citation: repository?.citation ?? null,
  };
}

export function outputCheck(task: CommissionTask, output: GatewayResult["output"]) {
  if (output.kind !== "text") return "unexpected_output";
  if (output.finish === "refusal") return "refused";
  if (task === "palette")
    return output.proposedCalls.length === 1 ? "proposal_validated" : "missing_proposal";
  const text = output.text.trim();
  if (!text) return "empty";
  if (task === "repository")
    return /^inspect_image$/u.test(text) ? "source_match" : "source_mismatch";
  return task === "creative" ? "requires_creative_review" : "text_present";
}

export async function commissioningSequence<T>(
  tasks: readonly CommissionTask[],
  execute: (task: CommissionTask) => Promise<T>,
  completed: (row: T) => boolean,
) {
  const rows: (
    { task: CommissionTask; result: T } | { task: CommissionTask; status: "NOT_RUN" }
  )[] = [];
  let proceed = true;
  for (const task of tasks) {
    if (!proceed) {
      rows.push({ task, status: "NOT_RUN" });
      continue;
    }
    const result = await execute(task);
    rows.push({ task, result });
    proceed = completed(result);
  }
  return rows;
}
