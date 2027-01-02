import assert from "node:assert/strict";
import { test } from "node:test";
import type { GatewayResult } from "@generatedart/gateway";
import { approvedPrecision, pilotScope } from "../src/hardware-pilot.ts";
import { syntheticOptions, syntheticSession, type Cell, runCell } from "../src/index.ts";
import { structuredLookupTask } from "../src/workload.ts";

const cell: Cell = {
  candidate: "synthetic",
  route: "code",
  runtime: "llama.cpp",
  quantization: "4bit",
  contextTokens: 4096,
  concurrency: 1,
  phase: "cold",
};

function answer(prompt: string) {
  const name = /Find (sym_[a-z]{6})/u.exec(prompt)?.[1];
  assert.ok(name);
  const line = Number(new RegExp(`^(\\d+): ${name}$`, "mu").exec(prompt)?.[1]);
  return { name, line };
}

test("the approved artifact must match the selected precision, context, and route", () => {
  const approval = {
    contextTokens: 4096,
    routes: ["code"],
    artifact: { quantization: "Q4_K_M" },
  } as Parameters<typeof pilotScope>[0];
  assert.equal(approvedPrecision("Q8_0"), "8bit");
  assert.equal(approvedPrecision("BF16"), "reference");
  assert.equal(approvedPrecision("Q6_K"), null);
  assert.equal(pilotScope(approval, "4bit"), null);
  assert.equal(pilotScope(approval, "8bit"), "precision_not_approved");
  assert.equal(pilotScope({ ...approval, contextTokens: 2048 }, "4bit"), "context_not_approved");
  assert.equal(
    pilotScope({ ...approval, routes: ["reasoning"] }, "4bit"),
    "code_route_not_approved",
  );
});

test("JSON shape validity does not accept a wrong symbol or line", () => {
  const task = structuredLookupTask(397, 2700);
  assert.equal(task.input.operation, "generate");
  const expected = answer(task.input.messages[0]?.content ?? "");
  const result = (text: string, finish: "stop" | "length" = "stop") => {
    const output: GatewayResult["output"] = { kind: "text", finish, text, proposedCalls: [] };
    return { output } as GatewayResult;
  };
  assert.equal(task.accept(result(JSON.stringify(expected))), true);
  const incorrect = result(JSON.stringify({ ...expected, line: expected.line + 1 }));
  assert.ok(task.structuredOutputValid);
  assert.equal(task.structuredOutputValid(incorrect), true);
  assert.equal(task.accept(incorrect), false);
  for (const invalid of [
    result(JSON.stringify({ ...expected, tool: "execute" })),
    result(`{"name":"${expected.name}","line":2,"line":${expected.line}}`),
    result(JSON.stringify(expected), "length"),
  ])
    assert.equal(task.structuredOutputValid(invalid), false);
});

test("fresh-process protocol records three warmups and twenty requests on the fixture clock", async () => {
  const timing = { firstTokenMs: 200, outputTokens: 8, msPerToken: 20 };
  const options = syntheticOptions(timing);
  let requests = 0;
  const result = await options.clock.drive(
    runCell(
      { cell, pinned: null, blocked: [] },
      {
        ...options,
        evidenceClass: "observed",
        processPerRequest: true,
        workload: (_route, seed, bytes) => structuredLookupTask(seed, bytes),
        open: async () => ({
          ...syntheticSession(cell, options.clock, timing, () => {
            requests++;
            return [
              { type: "wait", ms: 200 },
              { type: "text", text: '{"name":"sym_aaaaaa","line":1}' },
              { type: "usage", inputTokens: 3482, outputTokens: 8 },
              { type: "done", finish: "stop" },
            ];
          }),
          takeNativeTiming: () => ({ firstTokenMs: 180, elapsedMs: 199 }),
        }),
      },
    ),
  );
  assert.equal(result.status, "complete");
  assert.equal(result.evidenceClass, "synthetic");
  assert.equal(requests, 23);
  assert.equal(result.rows.length, 20);
  assert.deepEqual(
    result.processPerRequest?.warmups.map((row) => row.index),
    [-1, -2, -3],
  );
  assert.equal(result.summary.accepted.hits, 0);
  assert.ok(result.rows.every((row) => row.structuredOutputValid));
  assert.equal(result.summary.prefillTokensPerSecond, null);
  assert.equal(result.summary.decodeTokensPerSecond, null);
});
