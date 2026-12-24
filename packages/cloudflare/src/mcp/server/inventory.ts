import {
  ConnectorError,
  type Outcome,
  refKey,
  type ResourceKind,
  type Schema,
} from "../../core/contracts/index.ts";
import type { InventoryDirectory, InventoryHost, Tool } from "../../inventory/graph/index.ts";
import { ACCOUNT_TOOLS } from "../../inventory/accounts/index.ts";
import { ADVANCED_TOOLS } from "../../inventory/advanced/index.ts";
import { NETWORK_TOOLS } from "../../inventory/network/index.ts";
import { STORAGE_TOOLS } from "../../inventory/storage/index.ts";
import { WORKER_TOOLS } from "../../inventory/workers/index.ts";
import type { GrantRegistry } from "../../identity/grants/index.ts";
import type { Adapter, OperationManifest, ToolDescriptor } from "../registry/index.ts";

/** The read-only tools of #77 to #81. */
export const INVENTORY = [
  ...ACCOUNT_TOOLS,
  ...ADVANCED_TOOLS,
  ...NETWORK_TOOLS,
  ...STORAGE_TOOLS,
  ...WORKER_TOOLS,
] as unknown as readonly Tool<Readonly<Record<string, unknown>>>[];

/** The schema of `data` when a tool succeeds. MCP wants an object, so a list goes into `items`. */
function dataSchema({ name, outputSchema }: (typeof INVENTORY)[number]): {
  schema: Schema;
  isList: boolean;
} {
  const [ok] = (outputSchema["oneOf"] ?? []) as Schema[];
  const data = (ok?.["properties"] as Record<string, Schema> | undefined)?.["data"];
  if (!data) throw new TypeError(`${name} describes no result`);
  if (data["type"] !== "array") return { schema: data, isList: false };
  const properties = { items: data };
  return {
    schema: { type: "object", additionalProperties: false, required: ["items"], properties },
    isList: true,
  };
}

/**
 * The catalogue with the schemas and operations of the tools that exist. Risk, scope and
 * approval stay as the catalogue has them, so an implementation cannot lower them.
 */
export function withInventory(
  catalogue: readonly ToolDescriptor[],
  manifest: Pick<OperationManifest, "get">,
): ToolDescriptor[] {
  const tools = new Map(INVENTORY.map((tool) => [tool.name, tool]));
  const all = catalogue.map((draft): ToolDescriptor => {
    const tool = tools.get(draft.id);
    if (!tool) return draft;
    tools.delete(draft.id);
    // A tool reports an operation it cannot use as a missing part. Only without any is it useless.
    const usable = tool.operations.filter((id) => manifest.get(id)?.disabledReason === null);
    return {
      ...draft,
      version: draft.version + 1,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: dataSchema(tool).schema,
      transportOpIds: usable.length > 0 ? usable : tool.operations,
    };
  });
  const [unknown] = tools.keys();
  if (unknown !== undefined) throw new TypeError(`${unknown} is not in the catalogue`);
  return all;
}

/** Kinds whose provider ID is their name. For any other kind, a map without a name lacks it. */
const NAMED_BY_ID: readonly ResourceKind[] = ["worker", "r2_bucket", "pages_project"];

/**
 * What the inventory asks of a directory, answered from the grants. To the inventory, null for a
 * name means "not granted". Where the grants cannot tell, this refuses, and the inventory leaves
 * that part out and says that it is missing.
 */
export function directoryOf(grants: GrantRegistry): InventoryDirectory {
  return {
    resolve: (context, ref) => grants.resolve(context, ref),
    aliasOf: (context, kind, scope, id) => grants.aliasOf(context, kind, scope, id),
    granted: (context, kind, scope) => grants.granted(context, kind, scope),
    aliasOfName: (context, kind, scope, name) => {
      const found = grants.aliasOfName(context, kind, scope, name);
      if (found) return found;
      const held = grants.holdings(context);
      if ("reason" in held) return null;
      const within = new Set(grants.granted(context, kind, scope).map(refKey));
      const items = held.items.filter(({ ref }) => within.has(refKey(ref)));
      const nameless = items.some((i) => i.name === null && i.id !== null);
      if (nameless && !NAMED_BY_ID.includes(kind))
        throw new ConnectorError("operation_disabled", "a granted resource has no known name");
      if (items.some((i) => (i.name ?? i.id) === name))
        throw new ConnectorError("conflict", "two granted resources have this name");
      return null;
    },
  };
}

/** One adapter for each inventory tool. */
export function inventoryAdapters(host: InventoryHost): (toolId: string) => Adapter | undefined {
  const adapters = new Map(
    INVENTORY.map((tool): [string, Adapter] => {
      const { isList } = dataSchema(tool);
      return [
        tool.name,
        async ({ context, input }): Promise<Outcome<unknown>> => {
          const outcome = await tool.run(host, context, input);
          if (!isList || outcome.data === null) return outcome;
          if (!Array.isArray(outcome.data))
            throw new ConnectorError("malformed_response", "expected a list");
          return { ...outcome, data: { items: outcome.data } };
        },
      ];
    }),
  );
  return (toolId) => adapters.get(toolId);
}
