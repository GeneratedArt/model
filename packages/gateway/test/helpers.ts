import {
  FakeAdapter,
  Gateway,
  type GatewayEvent,
  type GatewayOptions,
  type GatewayRequest,
  type ModelDescriptor,
  type PolicyPort,
  type ToolDefinition,
} from "../src/index.ts";

export const allowAll: PolicyPort = () => ({
  allow: true,
  reason: "synthetic_policy",
  policyVersion: "policy-test",
});

export const model = (overrides: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  id: "synthetic-coder",
  adapterId: "fake",
  runtimeName: "synthetic",
  revision: "r1",
  weightsDigest: null,
  tokenizer: "words",
  quantization: "none",
  operations: ["generate", "propose_tool", "embed", "rerank"],
  routes: ["code", "embedding", "reranking"],
  contextTokens: 1000,
  maxOutputTokens: 100,
  imageTokens: null,
  maxClassification: "private",
  rights: {
    license: "LicenseRef-synthetic",
    status: "verified",
    permittedPurposes: ["engineering"],
    basis: null,
    expiresAt: null,
  },
  enabled: true,
  ...overrides,
});

export const request = (overrides: Partial<GatewayRequest> = {}): GatewayRequest => ({
  project: "synthetic",
  principal: { id: "reader-1", role: "reader" },
  classification: "public",
  purpose: "engineering",
  route: "code",
  input: { operation: "generate", messages: [{ role: "user", content: "SENTINEL explain" }] },
  contextLimit: 1000,
  deadlineMs: 10_000,
  budget: { maxOutputTokens: 50, maxAttempts: 1 },
  ...overrides,
});

export const readFile: ToolDefinition = {
  name: "read_file",
  description: "Read one file",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: { path: { type: "string", maxLength: 100 } },
  },
};

export const proposeInput = {
  operation: "propose_tool",
  messages: [{ role: "user", content: "read it" }],
  tools: ["read_file"],
} as const;

export function setup(options: Partial<GatewayOptions> & { adapter?: FakeAdapter } = {}) {
  const { adapter = new FakeAdapter(), ...rest } = options;
  const events: GatewayEvent[] = [];
  const gateway = new Gateway({
    models: [model()],
    adapters: [adapter],
    routes: [
      { route: "code", models: ["synthetic-coder"], fallback: false },
      { route: "embedding", models: ["synthetic-coder"], fallback: false },
      { route: "reranking", models: ["synthetic-coder"], fallback: false },
    ],
    tools: [readFile],
    policy: allowAll,
    today: () => "2026-01-01T00:00:00.000Z",
    onEvent: (event) => events.push(event),
    ...rest,
  });
  return { gateway, adapter, events };
}
