import type { OperationDescriptor } from "../../core/contracts/index.ts";
import type { ToolDescriptor } from "../../mcp/registry/index.ts";
import { exampleInput } from "./example.ts";

/** What the manifest says about an operation, or null when it does not have it. */
export type Lookup = (id: string) => OperationDescriptor | null;

/** Why a tool cannot run live, or null when only an adapter and a grant are missing. */
export function blockedBy(tool: ToolDescriptor, lookup: Lookup): string | null {
  if (!tool.enabled) return "withdrawn";
  for (const id of tool.transportOpIds) {
    const operation = lookup(id);
    if (operation === null) return `\`${id}\` is not in the manifest`;
    if (operation.disabledReason !== null) return `\`${id}\` is off: ${operation.disabledReason}`;
  }
  return null;
}

/** The one line about what stands between a tool and a live call. */
function live(tool: ToolDescriptor, { lookup, connected }: Source): string {
  if (tool.approvalClass !== "none") return "never: it only simulates";
  const blocked = blockedBy(tool, lookup);
  if (blocked !== null) return `unavailable: ${blocked}`;
  return connected.has(tool.id) ? "connected, for fixtures only" : "no adapter yet";
}

const RETRY = {
  read: "Safe. The transport retries within the deadline and honours `Retry-After`.",
  write: "Never. After `unknown`, read the provider first.",
};

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const row = (...cells: string[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: string[], rows: string[][]) =>
  [row(...head), row(...head.map(() => "---")), ...rows.map((cells) => row(...cells))].join("\n");
const code = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

function operationRow(id: string, lookup: Lookup): string[] {
  const o = lookup(id);
  if (o === null) return [`\`${id}\``, "unknown", "unknown", "unknown", "not in the manifest"];
  const { mode, maxPageSize } = o.pagination;
  return [
    `\`${id}\` v${o.version}`,
    o.method === null ? "local" : `\`${o.method} ${o.path ?? ""}\``,
    o.permissionCandidates.join(" or ") || "not named",
    maxPageSize === null ? mode : `${mode}, up to ${maxPageSize}`,
    o.disabledReason === null ? "on" : `off: ${o.disabledReason}`,
  ];
}

function toolSection(tool: ToolDescriptor, source: Source): string {
  const { lookup } = source;
  const isWrite = tool.approvalClass !== "none";
  const inputs = tool.inputSchema["properties"] as Record<string, unknown>;
  const required = tool.inputSchema["required"] as string[];
  const outputs = Object.keys((tool.outputSchema["properties"] ?? {}) as object);
  const approval = { none: "none", operator: "an operator", owner: "the owner" };
  return [
    `### ${tool.id}`,
    tool.description,
    table(
      ["", ""],
      [
        ["Version", String(tool.version)],
        ["Risk", `\`${tool.risk}\``],
        ["Approval", approval[tool.approvalClass]],
        ["Scope", tool.scopeClass],
        ["Live", live(tool, source)],
        ["Retry", RETRY[isWrite ? "write" : "read"]],
        ["Cursor", "cursor" in inputs ? "yes, bound to the caller and the query" : "no"],
        ["Returns", outputs.map((name) => `\`${name}\``).join(", ") || "one of several shapes"],
      ],
    ),
    tool.localAlgorithm === null
      ? table(
          ["Operation", "Request", "Permission", "Paging", "State"],
          tool.transportOpIds.map((id) => operationRow(id, lookup)),
        )
      : `Sends nothing. Local algorithm \`${tool.localAlgorithm}\`.`,
    table(
      ["Input", "Required"],
      Object.keys(inputs).map((name) => [`\`${name}\``, required.includes(name) ? "yes" : "no"]),
    ),
    code(exampleInput(tool)),
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

export interface Source {
  /** Tools that have an adapter in the host. */
  readonly connected: ReadonlySet<string>;
  readonly tools: readonly ToolDescriptor[];
  readonly lookup: Lookup;
  readonly manifestDigest: string;
  /** Commit of the provider's schema the manifest was reviewed against. */
  readonly schemaRevision: string;
}

/** The reference page, as a function of the descriptors and the manifest alone. */
export function renderReference(source: Source): string {
  const { tools, lookup, manifestDigest, schemaRevision } = source;
  const sorted = [...tools].sort((a, b) => (a.id < b.id ? -1 : 1));
  const blocked = sorted.filter((tool) => blockedBy(tool, lookup) !== null).length;
  return `${[
    "# Tool reference",
    "<!-- Written by test/guide/reference/write.ts from the tool descriptors. Do not edit. -->",
    `${sorted.length} tools, from the descriptors in [the registry](../../mcp/registry/README.md) and the operation manifest \`${manifestDigest}\`, reviewed against [cloudflare/api-schemas](https://github.com/cloudflare/api-schemas/tree/${schemaRevision}) at \`${schemaRevision}\`.`,
    `**None of them runs against Cloudflare.** ${blocked} are unavailable even with an adapter, and the table says why. All results so far are \`evidenceClass: "synthetic"\`.`,
    "Try one offline:",
    "```bash\nnode packages/cloudflare/src/guide/reference/example.ts get_zone\n```",
    "What holds for all of them is in [Errors and answers](answers.md). A permission is a candidate from the provider's schema. Any one of those named may do.",
    table(
      ["Tool", "Risk", "Live"],
      sorted.map((tool) => [`[${tool.id}](#${tool.id})`, `\`${tool.risk}\``, live(tool, source)]),
    ),
    "## Tools",
    ...sorted.map((tool) => toolSection(tool, source)),
  ].join("\n\n")}\n`;
}
