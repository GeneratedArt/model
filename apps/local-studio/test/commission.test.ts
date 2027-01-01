import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ToolRegistry } from "../../../packages/gateway/src/tools.ts";
import {
  COMMISSION_TASKS,
  commissioningSequence,
  outputCheck,
  prepareTask,
} from "../src/commission.ts";
import { paletteEvent, PALETTE_TOOL } from "../src/proposal.ts";

const approval = {
  project: "offline",
  routes: ["reasoning", "creative_code", "code"],
  contextTokens: 512,
  maxOutputTokens: 96,
  wallMs: 2000,
  toolCalling: "unsupported",
} as const;

test("commissions in order and records tasks skipped after a failure", async () => {
  const seen: string[] = [];
  const rows = await commissioningSequence(
    COMMISSION_TASKS,
    (task) => {
      seen.push(task);
      return Promise.resolve(task === "text");
    },
    (passed) => passed,
  );
  assert.deepEqual(seen, ["text", "creative"]);
  assert.deepEqual(rows, [
    { task: "text", result: true },
    { task: "creative", result: false },
    { task: "repository", status: "NOT_RUN" },
  ]);
});

test("repository task cites an exact Git object and checks its answer without executing it", () => {
  const { citation, request } = prepareTask("repository", approval);
  assert.ok(citation);
  const source = spawnSync("git", ["show", `${citation.revision}:${citation.path}`], {
    encoding: "utf8",
  });
  assert.equal(source.status, 0);
  const line = source.stdout.split("\n")[citation.line - 1];
  assert.ok(line);
  assert.equal(citation.digest, `sha256:${createHash("sha256").update(line).digest("hex")}`);
  assert.equal(request.route, "code");
  assert.equal(
    outputCheck("repository", {
      kind: "text",
      text: "inspect_image\n",
      finish: "stop",
      proposedCalls: [],
    }),
    "source_match",
  );
  assert.equal(
    outputCheck("repository", {
      kind: "text",
      text: "generate",
      finish: "stop",
      proposedCalls: [],
    }),
    "source_mismatch",
  );
  assert.equal(
    outputCheck("creative", {
      kind: "text",
      text: "artist expression",
      finish: "stop",
      proposedCalls: [],
    }),
    "requires_creative_review",
  );
});

test("accepts only explicitly offered, schema-checked palette proposals", () => {
  assert.throws(() => prepareTask("palette", approval), /palette_proposals_unapproved/u);
  const allowed = prepareTask("palette", { ...approval, toolCalling: "palette-json" });
  assert.equal(allowed.request.input.operation, "propose_tool");
  const tools = new ToolRegistry([PALETTE_TOOL]);
  const colors = ["#010203", "#ABCDEF", "#DD0044"];
  const proposal = paletteEvent(JSON.stringify({ colors }), "stop");
  assert.deepEqual(tools.check([PALETTE_TOOL.name], proposal.name, proposal.argumentsJson), {
    name: "suggest_palette",
    arguments: { colors },
  });
  assert.throws(() => tools.check([], proposal.name, proposal.argumentsJson), /tool_not_offered/u);
  const extra = paletteEvent(JSON.stringify({ colors, option: "extra" }), "stop");
  assert.throws(
    () => tools.check([extra.name], extra.name, extra.argumentsJson),
    /arguments_do_not_match_schema/u,
  );
  assert.throws(() => paletteEvent(proposal.argumentsJson, "length"), /proposal_not_complete/u);
  assert.throws(() => paletteEvent("[]", "stop"), /arguments_not_object/u);
});
