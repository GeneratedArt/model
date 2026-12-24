import assert from "node:assert/strict";
import dns from "node:dns";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import {
  FakeAdapter,
  type FakeStep,
  Gateway,
  GatewayError,
  type GatewayErrorCode,
  type GatewayOptions,
  type GatewayRequest,
  type ModelDescriptor,
  planContext,
  VirtualClock,
} from "../src/index.ts";
import { Slots } from "../src/slots.ts";
import { allowAll, model, proposeInput, readFile, request, setup } from "./helpers.ts";

const fails = async (promise: Promise<unknown>, code: GatewayErrorCode, reason?: string) => {
  let caught: GatewayError | undefined;
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof GatewayError, String(error));
    assert.equal(error.code, code);
    if (reason !== undefined) assert.equal(error.reason, reason);
    assert.ok(!JSON.stringify([error.message, error.reason]).includes("SENTINEL"));
    caught = error;
    return true;
  });
  return caught!;
};
const done: FakeStep = { type: "done", finish: "stop" };
const say = (text: string): FakeStep => ({ type: "text", text });
const scripted = (...scripts: FakeStep[][]) =>
  new FakeAdapter({ script: (_, n) => scripts[Math.min(n, scripts.length) - 1]! });

// Network spy: nothing in this file may open a socket or resolve a name.
const network: string[] = [];
const real = { connect: net.Socket.prototype.connect, lookup: dns.lookup };
before(() => {
  net.Socket.prototype.connect = function () {
    network.push("connect");
    throw new Error("network use in a test");
  };
  Object.assign(dns, { lookup: () => network.push("lookup") });
});
after(() => {
  net.Socket.prototype.connect = real.connect;
  Object.assign(dns, { lookup: real.lookup });
  assert.deepEqual(network, []);
});

describe("results", () => {
  it("returns text with model identity, usage and a synthetic label", async () => {
    const { gateway, events } = setup();
    const result = await gateway.run(request());
    assert.equal(result.output.kind, "text");
    assert.equal(result.evidenceClass, "synthetic");
    assert.equal(gateway.synthetic, true);
    assert.equal(result.model.revision, "r1");
    assert.equal(result.runtime, "fake");
    assert.deepEqual(result.promptTokens, { count: 3, method: "exact" });
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2 });
    assert.equal(result.policyVersion, "policy-test");
    const again = await setup().gateway.run(request());
    assert.deepEqual(again.output, result.output);
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events).includes("SENTINEL"));
  });

  it("embeds and reranks in input order", async () => {
    const { gateway } = setup();
    const embedded = await gateway.run(
      request({ route: "embedding", input: { operation: "embed", inputs: ["a", "b"] } }),
    );
    assert.ok(embedded.output.kind === "embeddings" && embedded.output.vectors.length === 2);
    const ranked = await gateway.run(
      request({
        route: "reranking",
        input: { operation: "rerank", query: "seed size", documents: ["size", "seed size", "x"] },
      }),
    );
    assert.deepEqual(ranked.output, { kind: "scores", scores: [0.5, 1, 0] });
  });

  it("rejects malformed vectors", async () => {
    const adapter = new FakeAdapter();
    for (const vectors of [[], [[1], [1, 2]], [[NaN], [1]], [[], []]]) {
      adapter.embed = async () => ({ vectors, usage: { inputTokens: 1, outputTokens: 0 } });
      const input = { operation: "embed", inputs: ["a", "b"] } as const;
      await fails(
        setup({ adapter }).gateway.run(request({ route: "embedding", input })),
        "malformed_response",
      );
    }
  });

  it("reports a refusal as a result", async () => {
    const adapter = scripted([{ type: "done", finish: "refusal" }]);
    const { gateway, events } = setup({ adapter });
    const { output } = await gateway.run(request());
    assert.ok(output.kind === "text" && output.finish === "refusal");
    assert.equal(events[0]?.refused, true);
  });

  it("does not take an impossible zero for a measurement", async () => {
    const zero: FakeStep = { type: "usage", inputTokens: 0, outputTokens: 0 };
    const usageOf = async (...steps: FakeStep[]) =>
      (
        await setup({ adapter: scripted([...steps, zero, done]) }).gateway.run(
          request({ input: proposeInput }),
        )
      ).usage;
    const call: FakeStep = {
      type: "tool_call",
      name: "read_file",
      argumentsJson: '{"path":"a"}',
    };
    for (const wrote of [say("x"), call]) {
      assert.deepEqual(await usageOf(wrote), { inputTokens: null, outputTokens: null });
    }
    // An empty answer may well have cost nothing.
    assert.deepEqual(await usageOf(), { inputTokens: null, outputTokens: 0 });
  });

  it("reports usage as unknown once an earlier attempt failed", async () => {
    const usage: FakeStep = { type: "usage", inputTokens: 3, outputTokens: 1 };
    const adapter = scripted([say("par")], [say("whole"), usage, done]);
    const { gateway, events } = setup({ adapter });
    const result = await gateway.run(request({ budget: { maxOutputTokens: 50, maxAttempts: 2 } }));
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 1 });
    assert.deepEqual(events[0]?.usage, { inputTokens: null, outputTokens: null });
  });

  it("keeps unreported usage unknown", async () => {
    const { gateway } = setup({ adapter: scripted([say("x"), done]) });
    const { usage } = await gateway.run(request());
    assert.deepEqual(usage, { inputTokens: null, outputTokens: null });
  });
});

describe("policy and routing", () => {
  const rejection = async (
    options: Partial<GatewayOptions>,
    overrides: Partial<GatewayRequest> = {},
    code: GatewayErrorCode = "no_route",
  ) => {
    const { gateway, adapter } = setup(options);
    const error = await fails(gateway.run(request(overrides)), code);
    assert.equal(adapter.calls.length, 0, "nothing was dispatched");
    return error.rejections.map((r) => r.reason);
  };
  const withModel = (overrides: Partial<ModelDescriptor>) => ({ models: [model(overrides)] });
  const rights = (overrides: Partial<ModelDescriptor["rights"]>) =>
    withModel({ rights: { ...model().rights, ...overrides } });

  it("denies everything without a policy", async () => {
    const adapter = new FakeAdapter();
    const gateway = new Gateway({
      models: [model()],
      adapters: [adapter],
      routes: [{ route: "code", models: ["synthetic-coder"], fallback: true }],
    });
    const error = await fails(gateway.run(request()), "policy_denied");
    assert.deepEqual(error.rejections, [
      { modelId: "synthetic-coder", reason: "no_policy_configured" },
    ]);
    assert.equal(adapter.calls.length, 0);
  });

  it("declines models whose facts or rights do not fit", async () => {
    assert.deepEqual(await rejection(withModel({ enabled: false })), ["model_disabled"]);
    assert.deepEqual(await rejection(withModel({ routes: ["research"] })), ["route_not_supported"]);
    assert.deepEqual(await rejection(rights({ status: "unverified" })), ["rights_not_verified"]);
    assert.deepEqual(await rejection(rights({ expiresAt: "2025-12-31T00:00:00.000Z" })), [
      "rights_expired",
    ]);
    assert.deepEqual(await rejection({}, { purpose: "training" }), ["purpose_not_permitted"]);
    assert.deepEqual(await rejection({}, { classification: "restricted" }), [
      "classification_too_high",
    ]);
    assert.deepEqual(await rejection({}, { route: "research" }), []);
  });

  it("declines images on a text-only route, including private media", async () => {
    const input = {
      operation: "inspect_image",
      messages: [{ role: "user", content: "what is this" }],
      images: [{ mediaType: "image/png", bytes: Buffer.from("89504e470d0a1a0a", "hex") }],
    } as const;
    await rejection({}, { input }, "invalid_request");
    // Even a model that supports both never receives an image on a text route.
    const both = { operations: ["generate", "inspect_image"], routes: ["code", "vision"] } as const;
    await rejection(withModel(both), { input }, "invalid_request");
    await rejection({}, { input: { operation: "embed", inputs: ["a"] } }, "invalid_request");
    const visionRoute = { route: "vision", models: ["synthetic-coder"], fallback: false } as const;
    assert.deepEqual(
      await rejection(
        { ...withModel({ routes: ["vision"] }), routes: [visionRoute] },
        { route: "vision", input },
      ),
      ["operation_not_supported"],
    );
    const vision = model({
      operations: ["inspect_image"],
      routes: ["vision"],
      maxClassification: "public",
      imageTokens: 100,
    });
    const options = {
      models: [vision],
      routes: [{ route: "vision", models: [vision.id], fallback: false }],
    } as const;
    const { gateway } = setup(options);
    assert.equal((await gateway.run(request({ route: "vision", input }))).output.kind, "text");
    assert.deepEqual(
      await rejection(options, { route: "vision", input, classification: "private" }),
      ["classification_too_high"],
    );
    const mislabelled = [{ mediaType: "image/jpeg", bytes: input.images[0].bytes }] as const;
    await rejection(
      options,
      { route: "vision", input: { ...input, images: mislabelled } },
      "invalid_request",
    );
  });

  it("never falls back to a hosted model", async () => {
    const hosted = new FakeAdapter({ id: "hosted", hosting: "hosted" });
    const local = scripted([{ type: "fail", kind: "unavailable" }]);
    const options = {
      models: [model(), model({ id: "hosted-model", adapterId: "hosted" })],
      adapters: [local, hosted],
      routes: [{ route: "code", models: ["synthetic-coder", "hosted-model"], fallback: true }],
    } as const;
    const { gateway } = setup(options);
    const budget = { maxOutputTokens: 50, maxAttempts: 5 };
    await fails(gateway.run(request({ budget })), "model_unavailable");
    assert.equal(hosted.calls.length, 0);

    // Even when enabled, private data stays local and policy still decides.
    const enabled = setup({ ...options, hosted: "enabled" });
    await fails(
      enabled.gateway.run(request({ budget, classification: "internal" })),
      "model_unavailable",
    );
    const denied = setup({
      ...options,
      hosted: "enabled",
      policy: (query) => ({
        allow: query.operation !== "model.invoke_hosted",
        reason: "hosted_denied",
        policyVersion: "p",
      }),
    });
    await fails(denied.gateway.run(request({ budget })), "model_unavailable");
    assert.equal(hosted.calls.length, 0);
  });

  it("treats an adapter as hosted unless it is known to be local", async () => {
    for (const hosting of ["remote", undefined, null, "Loopback"]) {
      const adapter = new FakeAdapter();
      Object.assign(adapter, { hosting });
      assert.throws(() => setup({ adapter }), /unknown hosting/);
      // Changed after registration.
      const later = setup();
      Object.assign(later.adapter, { hosting });
      const error = await fails(later.gateway.run(request()), "no_route");
      assert.deepEqual(error.rejections, [
        { modelId: "synthetic-coder", reason: "hosted_disabled" },
      ]);
    }
  });

  it("refuses a model description it cannot judge", async () => {
    const bad: object[] = [
      { enabled: "false" },
      { contextTokens: NaN },
      { maxOutputTokens: Infinity },
      { imageTokens: undefined },
      { maxClassification: "secret" },
      { routes: ["shell"] },
      { operations: "generate" },
      { weightsDigest: "unknown" },
      { runtimeName: "" },
      { rights: undefined },
      ...[undefined, "31 Dec 2020", "2099-01-01T00:00:00+14:00", "2099-01-01"].map((expiresAt) => ({
        rights: { ...model().rights, expiresAt },
      })),
      { rights: { ...model().rights, permittedPurposes: "engineering" } },
      { rights: { ...model().rights, status: "Verified" } },
    ];
    for (const overrides of bad) {
      const broken = { ...model(), ...overrides };
      assert.throws(() => setup({ models: [broken] }), /descriptor 0 is not valid/);
      const changing = model();
      const { gateway, adapter } = setup({ models: [changing] });
      Object.assign(changing, overrides);
      const error = await fails(gateway.run(request()), "no_route");
      assert.equal(error.rejections[0]?.reason, "descriptor_invalid");
      assert.equal(adapter.calls.length, 0);
    }
    const expiring = rights({ expiresAt: "2099-01-01T00:00:00.000Z" });
    assert.ok(await setup(expiring).gateway.run(request()));
    // Without a usable clock an expiry cannot be judged.
    const today = () => "";
    assert.deepEqual(await rejection({ ...expiring, today }), ["rights_expired"]);
  });

  it("considers only the first model without fallback, whatever ruled it out", async () => {
    const hosted = () => new FakeAdapter({ id: "hosted", hosting: "hosted" });
    const long = { contextLimit: 9000, budget: { maxOutputTokens: 50, maxAttempts: 5 } };
    const cases: [Partial<ModelDescriptor>, GatewayErrorCode][] = [
      [{ contextTokens: 51 }, "context_overflow"],
      [{ enabled: false }, "no_route"],
      [{ rights: { ...model().rights, status: "revoked" } }, "no_route"],
    ];
    for (const [overrides, code] of cases) {
      const run = (fallback: boolean, other = hosted()) =>
        setup({
          models: [model(overrides), model({ id: "hosted-model", adapterId: "hosted" })],
          adapters: [new FakeAdapter(), other],
          routes: [{ route: "code", models: ["synthetic-coder", "hosted-model"], fallback }],
          hosted: "enabled",
        }).gateway.run(request(long));
      const unused = hosted();
      await fails(run(false, unused), code);
      assert.equal(unused.calls.length, 0);
      const result = await run(true);
      assert.equal(result.model.id, "hosted-model");
      const passedOver = [...result.rejections, ...result.attempts].map((entry) => entry.modelId);
      assert.deepEqual(passedOver, ["synthetic-coder", "hosted-model"], "the switch is visible");
    }
  });

  it("takes only an exact true from policy as permission", async () => {
    for (const allow of ["false", "true", 1, {}, null]) {
      for (const operation of ["model.invoke", "tool.propose"]) {
        const { gateway, adapter } = setup({
          policy: (query) =>
            ({
              allow: query.operation === operation ? allow : true,
              reason: "x",
              policyVersion: "p",
            }) as never,
        });
        await fails(gateway.run(request({ input: proposeInput })), "policy_denied");
        assert.equal(adapter.calls.length, 0);
      }
    }
  });

  it("refuses images whose token cost is unknown", async () => {
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk",
      "base64",
    );
    const input = {
      operation: "inspect_image",
      messages: [{ role: "user", content: "look" }],
      images: [{ mediaType: "image/png", bytes }],
    } as const;
    const adapter = new FakeAdapter();
    adapter.countTokens = () => Promise.resolve(null);
    const run = (imageTokens: number | null) =>
      setup({
        adapter,
        models: [model({ operations: ["inspect_image"], routes: ["vision"], imageTokens })],
        routes: [{ route: "vision", models: ["synthetic-coder"], fallback: false }],
      }).gateway.run(request({ route: "vision", input }));
    await fails(run(null), "context_overflow", "image_tokens_unknown");
    assert.equal((await run(100)).output.kind, "text");
  });

  it("tells the runtime to stop once an attempt has ended", async () => {
    const signals: AbortSignal[] = [];
    const adapter = new FakeAdapter();
    const chat = adapter.chat.bind(adapter);
    adapter.chat = (call, signal) => {
      signals.push(signal);
      return chat(call, signal);
    };
    await setup({ adapter }).gateway.run(request());
    assert.deepEqual(
      signals.map((signal) => signal.aborted),
      [true],
    );
  });

  it("moves to the next local model only when the route allows it", async () => {
    const second = new FakeAdapter({ id: "second" });
    const run = (fallback: boolean) =>
      setup({
        models: [model(), model({ id: "backup", adapterId: "second" })],
        adapters: [scripted([{ type: "fail", kind: "unavailable" }]), second],
        routes: [{ route: "code", models: ["synthetic-coder", "backup"], fallback }],
      }).gateway.run(request({ budget: { maxOutputTokens: 50, maxAttempts: 2 } }));
    await fails(run(false), "model_unavailable");
    const result = await run(true);
    assert.equal(result.model.id, "backup");
    assert.deepEqual(result.attempts, [
      { modelId: "synthetic-coder", outcome: "model_unavailable", reportedTokens: null },
      { modelId: "backup", outcome: "ok", reportedTokens: 5 },
    ]);
  });
});

describe("tool proposals", () => {
  const call = (name: string, argumentsJson: string): FakeStep => ({
    type: "tool_call",
    name,
    argumentsJson,
  });
  const run = (adapter: FakeAdapter, options: Partial<GatewayOptions> = {}) =>
    setup({ adapter, ...options }).gateway.run(request({ input: proposeInput }));

  it("returns a valid call as a proposal", async () => {
    const { output } = await run(scripted([call("read_file", '{"path":"a.ts"}'), done]));
    assert.ok(output.kind === "text");
    assert.deepEqual(output.proposedCalls, [{ name: "read_file", arguments: { path: "a.ts" } }]);
  });

  it("rejects bogus arguments and tools that were not offered", async () => {
    for (const [name, args, reason] of [
      ["read_file", '{"path":1}', "arguments_do_not_match_schema"],
      ["read_file", '{"path":"a","mode":"w"}', "arguments_do_not_match_schema"],
      ["read_file", '{"path":', "arguments_not_json"],
      ["read_file", '["a"]', "arguments_do_not_match_schema"],
      ["run_shell", '{"path":"a"}', "tool_not_offered"],
    ] as const) {
      await fails(run(scripted([call(name, args), done])), "invalid_tool_call", reason);
    }
  });

  it("does not retry an invalid call, so the failure is visible", async () => {
    const adapter = scripted([call("run_shell", "{}"), done], [done]);
    const { gateway } = setup({ adapter });
    const budget = { maxOutputTokens: 50, maxAttempts: 3 };
    await fails(gateway.run(request({ input: proposeInput, budget })), "invalid_tool_call");
    assert.equal(adapter.calls.length, 1);
  });

  it("refuses unknown and denied tools before dispatch", async () => {
    const { gateway, adapter } = setup();
    const input = { ...proposeInput, tools: ["read_file", "run_shell"] };
    await fails(gateway.run(request({ input })), "unknown_tool");
    assert.equal(adapter.calls.length, 0);
    const denied = scripted([done]);
    await fails(
      run(denied, {
        policy: (query) => ({ ...allowAll(query), allow: query.operation !== "tool.propose" }),
      }),
      "policy_denied",
    );
    assert.equal(denied.calls.length, 0);
  });

  it("requires closed schemas", () => {
    const open = { ...readFile, parameters: { type: "object", properties: {} } };
    assert.throws(() => setup({ tools: [open] }), /closed object/);
    const nested = (inner: object) => ({
      ...readFile,
      parameters: { type: "object", additionalProperties: false, properties: { opts: inner } },
    });
    for (const inner of [
      { type: "object" },
      {},
      { type: "array" },
      { type: "array", items: { type: "object", properties: {} } },
      { anyOf: [{ type: "string" }, { type: "object" }] },
    ]) {
      assert.throws(() => setup({ tools: [nested(inner)] }), /closed object/);
    }
    const list = { type: "array", items: { enum: ["a", "b"] } };
    setup({ tools: [nested(list)] });
  });
});

describe("streaming, retries and limits", () => {
  const budget = { maxOutputTokens: 50, maxAttempts: 3 };

  it("treats a stream without an end marker as interrupted, then retries", async () => {
    const adapter = scripted([say("par")], [say("whole"), done]);
    const { gateway, events } = setup({ adapter });
    const result = await gateway.run(request({ budget }));
    assert.ok(result.output.kind === "text" && result.output.text === "whole");
    assert.deepEqual(
      result.attempts.map((a) => a.outcome),
      ["stream_interrupted", "ok"],
    );
    assert.equal(events[0]?.attempts, 2);
  });

  it("does not retry after text was shown", async () => {
    const adapter = scripted([say("par")], [say("whole"), done]);
    const shown: string[] = [];
    const { gateway } = setup({ adapter });
    await fails(
      gateway.stream(request({ budget }), (text) => shown.push(text)),
      "stream_interrupted",
    );
    assert.deepEqual(shown, ["par"]);
    assert.equal(adapter.calls.length, 1);
  });

  it("stops at the attempt budget and records every attempt", async () => {
    const adapter = scripted([{ type: "fail", kind: "transient" }]);
    const error = await fails(
      setup({ adapter }).gateway.run(request({ budget })),
      "adapter_failure",
    );
    assert.equal(error.attempts.length, 3);
    assert.equal(adapter.calls.length, 3);
  });

  it("does not retry crashes or echo their messages", async () => {
    const adapter = scripted([{ type: "crash" }]);
    await fails(setup({ adapter }).gateway.run(request({ budget })), "adapter_failure");
    assert.equal(adapter.calls.length, 1);
  });

  it("rejects output beyond the budget or after the end", async () => {
    const over = scripted([{ type: "usage", inputTokens: 1, outputTokens: 51 }, done]);
    await fails(setup({ adapter: over }).gateway.run(request()), "output_limit");
    const late = scripted([done, say("more")]);
    await fails(setup({ adapter: late }).gateway.run(request()), "malformed_response");
  });

  it("bounds the size of the answer, tool calls included", async () => {
    const half = "x".repeat(5 * 1024 * 1024);
    const text = scripted([say(half), say(half), done]);
    await fails(setup({ adapter: text }).gateway.run(request()), "output_limit", "output_bytes");
    const call = {
      type: "tool_call",
      name: "read_file",
      argumentsJson: `"${half}${half}"`,
    } as const;
    const calls = scripted([call, done]);
    await fails(
      setup({ adapter: calls }).gateway.run(request({ input: proposeInput })),
      "output_limit",
      "output_bytes",
    );
  });

  it("refuses an overlong prompt before dispatch", async () => {
    const content = "word ".repeat(960);
    const input = { operation: "generate", messages: [{ role: "user", content }] } as const;
    const { gateway, adapter } = setup();
    await fails(gateway.run(request({ input })), "context_overflow");
    await fails(gateway.run(request({ contextLimit: 52 })), "context_overflow");
    assert.equal(adapter.calls.length, 0);
    assert.ok(await gateway.run(request({ contextLimit: 53 })));
    // A larger listed model is a valid choice, and skipping ahead costs no attempt.
    const larger = (fallback: boolean) =>
      setup({
        models: [model(), model({ id: "large", contextTokens: 2000 })],
        routes: [{ route: "code", models: ["synthetic-coder", "large"], fallback }],
      });
    await fails(
      larger(false).gateway.run(request({ input, contextLimit: 2000 })),
      "context_overflow",
    );
    const budget = { maxOutputTokens: 50, maxAttempts: 1 };
    const flaky = new FakeAdapter({
      script: (_, n) => (n === 1 ? [{ type: "fail", kind: "transient" }] : [done]),
    });
    for (const [maxAttempts, adapter] of [
      [1, new FakeAdapter()],
      [2, flaky],
    ] as const) {
      const { gateway } = setup({
        models: [model(), model({ id: "large", contextTokens: 2000 })],
        routes: [{ route: "code", models: ["synthetic-coder", "large"], fallback: true }],
        adapter,
      });
      const result = await gateway.run(
        request({ input, contextLimit: 2000, budget: { ...budget, maxAttempts } }),
      );
      assert.equal(result.model.id, "large");
      assert.equal(result.attempts.length, maxAttempts + 1);
    }
  });

  it("checks a very long list of inputs", async () => {
    const inputs = Array.from({ length: 300_000 }, () => "a");
    const { gateway } = setup();
    const long = request({ route: "embedding", input: { operation: "embed", inputs } });
    assert.equal((await gateway.run(long)).promptTokens.count, 17);
    inputs[150_000] = "a".repeat(1000);
    await fails(gateway.run(long), "context_overflow", "input_too_long");
  });

  it("bounds images by number, size and content", async () => {
    const png = (size = 8) => {
      const bytes = new Uint8Array(size);
      bytes.set([0x89, 0x50, 0x4e, 0x47]);
      return { mediaType: "image/png", bytes } as const;
    };
    const { gateway } = setup({
      models: [model({ routes: ["vision"], operations: ["inspect_image"], imageTokens: 1 })],
      routes: [{ route: "vision", models: ["synthetic-coder"], fallback: false }],
    });
    const messages = [{ role: "user", content: "look" }] as const;
    const run = (images: ReturnType<typeof png>[]) =>
      gateway.run(
        request({ route: "vision", input: { operation: "inspect_image", messages, images } }),
      );
    assert.ok(await run(Array.from({ length: 16 }, () => png())));
    assert.ok(await run([png(32 * 1024 * 1024)]));
    await fails(run([]), "invalid_request", "no_images");
    await fails(run(Array.from({ length: 17 }, () => png())), "invalid_request", "too_many_images");
    await fails(run([png(32 * 1024 * 1024 + 1)]), "invalid_request", "image_too_large");
    const other = { mediaType: "image/png", bytes: new Uint8Array(8) } as const;
    await fails(run([other]), "invalid_request", "image_type_mismatch");
  });

  it("uses a byte bound when the runtime cannot count", async () => {
    const { gateway } = setup({ adapter: new FakeAdapter({ countsTokens: false }) });
    const { promptTokens } = await gateway.run(request());
    assert.deepEqual(promptTokens, { count: 32, method: "upper_bound" });
  });

  it("validates requests", async () => {
    for (const overrides of [
      { deadlineMs: 0 },
      { principal: { id: "reader-1", role: "superuser" as "reader" } },
      { principal: { id: "", role: "reader" } },
      { project: "" },
      { purpose: "" },
      { deadlineMs: 2 ** 31 },
      { deadlineMs: NaN },
      { contextLimit: 1.5 },
      { budget: { maxOutputTokens: 1, maxAttempts: 11 } },
      { classification: "secret" as "public" },
      { sampling: { temperature: NaN } },
      { input: { operation: "generate", messages: [] } },
      { input: { operation: "shell" } as unknown as GatewayRequest["input"] },
    ] satisfies Partial<GatewayRequest>[]) {
      await fails(setup().gateway.run(request(overrides)), "invalid_request");
    }
  });

  it("rejects anything but plain text content, whatever the caller's types claim", async () => {
    const url = { type: "image_url", image_url: { url: "https://example.com/x.png" } };
    const generate = (messages: unknown) => ({ input: { operation: "generate", messages } });
    for (const overrides of [
      generate([{ role: "user", content: [url] }]),
      generate([{ role: "root", content: "x" }]),
      generate("text"),
      { route: "embedding", input: { operation: "embed", inputs: [[url]] } },
      { principal: null },
      { budget: null },
      { project: () => "x" },
      { maxTokens: 5 },
      { budget: { maxOutputTokens: 5, maxAttempts: 1, maxCost: 0 } },
      { sampling: { top_p: 1 } },
      { principal: { id: "a", role: "reader", admin: true } },
      { input: { ...request().input, tools: ["read_file"] } },
      generate([{ role: "user", content: "x", image_url: "https://example.com/x.png" }]),
    ]) {
      const { gateway, adapter } = setup();
      await fails(gateway.run({ ...request(), ...overrides } as never), "invalid_request");
      assert.equal(adapter.calls.length, 0);
    }
    await fails(setup().gateway.run({} as never), "invalid_request");
  });

  it("rejects usage that is not a count", async () => {
    for (const outputTokens of [NaN, -1, 1.5]) {
      const adapter = scripted([{ type: "usage", inputTokens: 1, outputTokens }, done]);
      await fails(setup({ adapter }).gateway.run(request()), "malformed_response");
    }
    const adapter = new FakeAdapter();
    adapter.embed = async () => ({
      vectors: [[1]],
      usage: { inputTokens: NaN, outputTokens: 0 },
    });
    const input = { operation: "embed", inputs: ["a"] } as const;
    await fails(
      setup({ adapter }).gateway.run(request({ route: "embedding", input })),
      "malformed_response",
    );
  });

  it("refuses an adapter that could never run anything", () => {
    for (const concurrency of [0, NaN, 0.5]) {
      assert.throws(() => setup({ adapter: new FakeAdapter({ concurrency }) }), /concurrency/);
    }
  });

  it("contains callbacks that reject later", async () => {
    const rejectLater = () => Promise.reject(new Error("callback failed")) as never;
    const { gateway } = setup({ onEvent: rejectLater });
    assert.ok(await gateway.run(request()));
    const adapter = scripted([say("a"), { type: "hang" }]);
    const streaming = setup({ adapter }).gateway.stream(request(), rejectLater);
    await fails(streaming, "cancelled", "stream_consumer_failed");
  });

  it("survives a failing observer", async () => {
    const { gateway } = setup({
      onEvent: () => {
        throw new Error("collector down");
      },
    });
    assert.ok(await gateway.run(request()));
  });
});

describe("time, cancellation and concurrency", () => {
  const slow = (clock: VirtualClock, concurrency = 1) =>
    new FakeAdapter({
      clock,
      concurrency,
      script: () => [{ type: "wait", ms: 100 }, say("x"), { type: "wait", ms: 50 }, done],
    });

  it("measures queue, first token and run time exactly", async () => {
    const clock = new VirtualClock();
    const { gateway } = setup({ adapter: slow(clock), clock });
    const [first, second] = await clock.drive(
      Promise.all([gateway.run(request()), gateway.run(request())]),
    );
    assert.deepEqual(first.timing, { queueMs: 0, firstTokenMs: 100, runMs: 150, totalMs: 150 });
    assert.deepEqual(second.timing, {
      queueMs: 150,
      firstTokenMs: 100,
      runMs: 150,
      totalMs: 300,
    });
  });

  it("counts the slot time of failed attempts but not queueing", async () => {
    const clock = new VirtualClock();
    const adapter = new FakeAdapter({
      clock,
      script: (_, n) => [
        { type: "wait", ms: 100 },
        n === 1 ? { type: "fail", kind: "transient" } : done,
      ],
    });
    const { gateway, events } = setup({ adapter, clock });
    await clock.drive(
      Promise.all([gateway.run(request({ budget })), gateway.run(request({ budget }))]),
    );
    const totals = events.map((e) => [e.busyMs, e.totalMs]);
    assert.equal(
      totals.reduce((n, [busy]) => n + busy!, 0),
      300,
    );
    assert.ok(totals.every(([busy, total]) => busy! <= total!));
  });

  it("honours the concurrency limit and bounds the queue", async () => {
    const clock = new VirtualClock();
    const adapter = slow(clock, 2);
    const { gateway } = setup({ adapter, clock, maxQueue: 1 });
    const outcomes = await clock.drive(
      Promise.allSettled(Array.from({ length: 5 }, () => gateway.run(request()))),
    );
    assert.equal(adapter.peak, 2);
    assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 3);
    for (const o of outcomes) {
      if (o.status === "rejected") assert.equal((o.reason as GatewayError).code, "overloaded");
    }
  });

  it("applies the deadline to a wedged runtime and frees the slot", async () => {
    const clock = new VirtualClock();
    const adapter = new FakeAdapter({
      clock,
      script: (_, n) => (n === 1 ? [{ type: "hang" }] : [done]),
    });
    const { gateway, events } = setup({ adapter, clock });
    await fails(clock.drive(gateway.run(request({ deadlineMs: 500 }))), "deadline_exceeded");
    assert.equal(events[0]?.totalMs, 500);
    assert.ok(await clock.drive(gateway.run(request())));
  });

  it("applies the deadline to a busy adapter that never lets timers run", async () => {
    let now = 0;
    const adapter = new FakeAdapter({
      script: () => {
        now += 100;
        return [say("late"), done];
      },
    });
    const clock = { now: () => now, after: () => () => undefined };
    const { gateway } = setup({ adapter, clock });
    await fails(gateway.run(request({ deadlineMs: 50 })), "deadline_exceeded");
  });

  it("returns a finished answer when the runtime holds the stream open", async () => {
    const clock = new VirtualClock();
    const adapter = new FakeAdapter({ clock, script: () => [say("x"), done, { type: "hang" }] });
    const { gateway } = setup({ adapter, clock });
    const { output, usage, timing } = await clock.drive(gateway.run(request()));
    assert.ok(output.kind === "text" && output.text === "x");
    assert.deepEqual(usage, { inputTokens: null, outputTokens: null });
    assert.equal(timing.totalMs, 1000);
  });

  it("checks the request that was submitted, not one changed later", async () => {
    const clock = new VirtualClock();
    const { gateway, adapter } = setup({ adapter: slow(clock), clock });
    const first = gateway.run(request());
    const changing = { ...request() };
    const second = gateway.run(changing);
    Object.assign(changing, { input: proposeInput, purpose: "training" });
    await clock.drive(Promise.all([first, second]));
    assert.equal(adapter.calls[1]?.tools.length, 0);
  });

  it("asks policy again after queueing", async () => {
    const clock = new VirtualClock();
    let allow = true;
    const { gateway, adapter } = setup({
      adapter: slow(clock),
      clock,
      policy: (query) => ({ ...allowAll(query), allow }),
    });
    const first = gateway.run(request());
    const second = gateway.run(request());
    allow = false;
    const outcome = fails(second, "policy_denied", "permission_ended");
    await clock.drive(Promise.all([first, outcome]));
    assert.equal(adapter.calls.length, 1);
  });

  it("asks policy again before a retry and before a fallback", async () => {
    for (const [kind, input, reason] of [
      ["transient", undefined, "permission_ended"],
      ["unavailable", undefined, "permission_ended"],
      ["transient", proposeInput, "tool_denied"],
    ] as const) {
      let allow = true;
      const second = new FakeAdapter({ id: "second" });
      const first = scripted([{ type: "fail", kind }]);
      const chat = first.chat.bind(first);
      first.chat = (call, signal) => {
        allow = false;
        return chat(call, signal);
      };
      const { gateway } = setup({
        models: [model(), model({ id: "backup", adapterId: "second" })],
        adapters: [first, second],
        routes: [{ route: "code", models: ["synthetic-coder", "backup"], fallback: true }],
        // Real time always passes, which would hide a check that only looks at queueing.
        clock: new VirtualClock(),
        policy: (query) => ({
          allow: allow || (input !== undefined && query.operation !== "tool.propose"),
          reason: "tool_denied",
          policyVersion: "p",
        }),
      });
      const asked = request({ budget, ...(input === undefined ? {} : { input }) });
      await fails(gateway.run(asked), "policy_denied", reason);
      assert.deepEqual([first.calls.length, second.calls.length], [1, 0]);
    }
  });

  it("passes over a fallback that lost its permission meanwhile", async () => {
    const adapters = ["a", "b", "c"].map(
      (id) =>
        new FakeAdapter({
          id,
          script: (_, n) => {
            if (id === "a") return [{ type: "fail", kind: "unavailable" }];
            return n === 1 ? [{ type: "fail", kind: "transient" }] : [done];
          },
        }),
    );
    let asked = 0;
    const { gateway } = setup({
      clock: new VirtualClock(),
      models: ["a", "b", "c"].map((id) => model({ id, adapterId: id })),
      adapters,
      routes: [{ route: "code", models: ["a", "b", "c"], fallback: true }],
      // Permitted when all three were first considered, and refused after that.
      policy: (query) => ({
        ...allowAll(query),
        allow: query.resource !== "model:b" || asked++ === 0,
      }),
    });
    // One each for a and c, and a retry. Passing over b costs none.
    const three = { maxOutputTokens: 50, maxAttempts: 3 };
    const result = await gateway.run(request({ budget: three }));
    assert.deepEqual(
      result.attempts.map((a) => a.outcome),
      ["model_unavailable", "policy_denied", "adapter_failure", "ok"],
    );
    assert.equal(adapters[1]?.calls.length, 0);
  });

  it("keeps the use a runtime reported, whatever it sends after that", async () => {
    const use = (inputTokens: number | null, outputTokens: number | null): FakeStep => ({
      type: "usage",
      inputTokens,
      outputTokens,
    });
    const fail: FakeStep = { type: "fail", kind: "interrupted" };
    const attempt = async (...steps: FakeStep[]) => {
      const error = await fails(
        setup({ adapter: scripted(steps) }).gateway.run(request()),
        "stream_interrupted",
      );
      return error.attempts[0]?.reportedTokens;
    };
    assert.equal(await attempt(use(4, 9000), use(null, null), fail), 9004);
    assert.equal(await attempt(use(4, 9000), use(0, 0), use(3, 1), fail), 9004);
    assert.equal(await attempt(use(0, 0), fail), null);
    assert.equal(await attempt(fail), null);
    const { usage } = await setup({
      adapter: scripted([use(4, 3), say("x"), use(null, 5), done]),
    }).gateway.run(request());
    assert.deepEqual(usage, { inputTokens: 4, outputTokens: 5 });

    const adapter = new FakeAdapter();
    const reported = { inputTokens: 5_000_000, outputTokens: null };
    adapter.embed = async () => ({ vectors: [], usage: reported });
    const input = { operation: "embed", inputs: ["a"] } as const;
    const error = await fails(
      setup({ adapter }).gateway.run(request({ route: "embedding", input })),
      "malformed_response",
    );
    assert.equal(error.attempts[0]?.reportedTokens, 5_000_000);
  });

  it("passes on a slot granted to a request that was cancelled in the same turn", async () => {
    const slots = new Slots(1, 2);
    const release = await slots.acquire(new AbortController().signal);
    const controller = new AbortController();
    const cancelled = slots.acquire(controller.signal);
    const next = slots.acquire(new AbortController().signal);
    controller.signal.addEventListener("abort", release, { capture: true });
    // Aborts first and is granted the slot before its rejection is handled.
    controller.abort(new Error("stop"));
    await assert.rejects(cancelled, /stop/);
    (await next)();
    (await slots.acquire(new AbortController().signal))();
  });

  it("asks about tools again after queueing and reports the policy that allowed the run", async () => {
    const clock = new VirtualClock();
    const now = { tools: true, version: "p1" };
    const { gateway, adapter } = setup({
      adapter: slow(clock),
      clock,
      policy: ({ operation }) => ({
        allow: operation !== "tool.propose" || now.tools,
        reason: "tool_denied",
        policyVersion: now.version,
      }),
    });
    const first = gateway.run(request());
    const second = gateway.run(request());
    const third = gateway.run(request({ input: proposeInput }));
    Object.assign(now, { tools: false, version: "p2" });
    const denied = fails(third, "policy_denied", "tool_denied");
    const [before, after] = await clock.drive(Promise.all([first, second, denied]));
    assert.deepEqual([before.policyVersion, after.policyVersion], ["p1", "p2"]);
    assert.equal(adapter.calls.length, 2);
  });

  it("applies the deadline while queued", async () => {
    const clock = new VirtualClock();
    const { gateway, adapter } = setup({ adapter: slow(clock), clock });
    const first = gateway.run(request());
    const second = gateway.run(request({ deadlineMs: 20 }));
    await fails(clock.drive(second), "deadline_exceeded");
    await clock.drive(first);
    assert.equal(adapter.calls.length, 1);
    assert.ok(await clock.drive(gateway.run(request())));
  });

  it("cancels before, during and never retries after cancellation", async () => {
    const { gateway, adapter } = setup();
    await fails(gateway.run(request(), AbortSignal.abort()), "cancelled");
    assert.equal(adapter.calls.length, 0);

    const controller = new AbortController();
    const talking = scripted([say("a"), { type: "hang" }]);
    const streaming = setup({ adapter: talking }).gateway.stream(
      request({ budget }),
      () => {
        controller.abort();
      },
      controller.signal,
    );
    const error = await fails(streaming, "cancelled");
    assert.equal(error.attempts.length, 1);
    assert.equal(talking.calls.length, 1);
  });
  const budget = { maxOutputTokens: 50, maxAttempts: 3 };
});

describe("context planning", () => {
  const item = (id: string, tokens: number, priority = 0, required = false) => ({
    id,
    tokens,
    priority,
    required,
  });

  it("keeps required items, fills by priority and lists what was left out", () => {
    const items = [item("low", 30, 2), item("high", 50, 1), item("rules", 40, 9, true)];
    assert.deepEqual(planContext(items, 100), {
      included: ["high", "rules"],
      omitted: ["low"],
      tokens: 90,
    });
    assert.equal(planContext(items, 39), null);
  });
});
