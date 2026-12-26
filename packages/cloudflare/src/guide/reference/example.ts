import { sha256 } from "@generatedart/contracts";
import {
  type Clock,
  createContext,
  type Outcome,
  parseDescriptor,
  type Schema,
  succeed,
} from "../../core/contracts/index.ts";
import { FixtureAudit, VirtualClock } from "../../core/fixtures/index.ts";
import { type OperationManifest, Registry, type ToolDescriptor } from "../../mcp/registry/index.ts";
import { REF_PATTERN } from "../../mcp/registry/schema.ts";
import { Connector } from "../../mcp/server/connector.ts";
import { HOST_TOOLS } from "../../mcp/server/host.ts";

const AT = "2026-01-01T00:00:00.000Z";

/** A small value that fits a schema. The same schema always gives the same value. */
export function exampleOf(schema: Schema, all = true): unknown {
  if ("const" in schema) return schema["const"];
  if (Array.isArray(schema["enum"])) return schema["enum"][0] as unknown;
  const options = (schema["oneOf"] ?? schema["anyOf"]) as Schema[] | undefined;
  if (options) return exampleOf(options.find((o) => o["type"] !== "null") ?? {}, all);
  switch (schema["type"]) {
    case "object": {
      const required = schema["required"] as string[];
      const fields = Object.entries(schema["properties"] as Record<string, Schema>);
      return Object.fromEntries(
        fields
          .filter(([name]) => all || required.includes(name))
          .map(([name, one]) => [name, exampleOf(one, all)]),
      );
    }
    case "array":
      return [exampleOf(schema["items"] as Schema, all)];
    case "integer":
    case "number":
      return Math.min(Math.max(1, (schema["minimum"] as number | undefined) ?? 1), 1e9);
    case "boolean":
      return false;
    case "string":
      return exampleText(schema);
    default:
      return null;
  }
}

/** Tried in this order. The first that fits a pattern is the example. */
const known = [
  ...["example", "plan_example01", sha256("example"), AT],
  ...["0123456789abcdef", "a".repeat(40), "TABLE", "images/"],
  ...["@cf/example/model", "/v1/example"],
];
function exampleText({ pattern, maxLength }: Schema): string {
  const text = pattern
    ? known.find((one) => new RegExp(pattern as string).test(one))
    : known[0]?.slice(0, maxLength as number | undefined);
  if (text === undefined || pattern === REF_PATTERN) return "ref_example01";
  return text;
}

export const exampleInput = ({ inputSchema }: ToolDescriptor) =>
  exampleOf(inputSchema, false) as Record<string, unknown>;

/** Every operation a tool may name, made up and turned on. It says nothing about the provider. */
const operations = new Map(
  HOST_TOOLS.flatMap((tool) =>
    tool.transportOpIds.map((id) => {
      const operation = parseDescriptor({
        ...{ id, version: 1, transport: "rest", method: "GET", path: `/synthetic/${id}` },
        ...{ scope: "account", targetKind: null, risk: "READ", dataClass: "metadata" },
        pagination: { mode: "single", maxPageSize: null },
        permissionCandidates: ["Synthetic Read"],
        ...{ entitlement: null, sourceRevision: "0".repeat(40), disabledReason: null },
      });
      return [id, operation] as const;
    }),
  ),
);
const manifest: OperationManifest = {
  digest: sha256("synthetic manifest of examples"),
  get: (id) => operations.get(id),
};

const registry = new Registry(HOST_TOOLS, manifest);

/** Runs one tool offline, with an answer made from its own output schema. */
export async function runExample(
  id: string,
  input: unknown,
  options: { granted?: boolean; clock?: Clock } = {},
): Promise<{ outcome: Outcome<unknown>; adapterCalls: number }> {
  const clock = options.clock ?? new VirtualClock(Date.parse(AT));
  let adapterCalls = 0;
  const session = {
    ...{ projectKey: "example", principalId: "agent:example" },
    environment: "development",
  } as const;
  const revision = "example-1";
  const connector = new Connector({
    registry,
    clock,
    evidenceClass: "synthetic",
    audit: new FixtureAudit(),
    log: () => undefined,
    grant: () => ({
      ...session,
      allowedToolIds: new Set(options.granted === false ? [] : [id]),
      expiresAt: "2099-01-01T00:00:00.000Z",
      revision,
    }),
    authorize: async () => ({
      ...{ allowed: true, reason: "example" },
      ...{ policyRevision: revision, grantRevision: revision },
    }),
    adapterFor: () => async (call) => {
      adapterCalls += 1;
      return succeed(exampleOf(call.tool.descriptor.outputSchema), {
        ...{ operationId: `tool.${id}`, operationVersion: 1, manifestDigest: null },
        ...{ evidenceClass: "synthetic", observedAt: AT },
        coverage: { complete: true, items: null, pages: null, missing: [] },
        ...{ requests: 0, providerRequestId: null },
      });
    },
  });
  const deadline = new Date(clock.now() + 10_000).toISOString();
  const context = createContext({ ...session, requestId: "req_example_01", deadline });
  return { outcome: await connector.invoke(id, input, context), adapterCalls };
}

if (import.meta.main) {
  const [id = ""] = process.argv.slice(2);
  const tool = HOST_TOOLS.find((one) => one.id === id);
  if (!tool) {
    console.error("Name one tool, for example get_zone. The reference lists them.");
    process.exitCode = 2;
  } else {
    const input = exampleInput(tool);
    const { outcome } = await runExample(id, input);
    console.log(JSON.stringify({ tool: id, input, outcome }, null, 2));
  }
}
