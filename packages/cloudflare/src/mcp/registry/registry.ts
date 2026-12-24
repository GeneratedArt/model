import { structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  approvalFor,
  type Check,
  compileSchema,
  type Environment,
  isMutation,
  type OperationDescriptor,
  type Risk,
  RISKS,
  type Schema,
} from "../../core/contracts/index.ts";
import { DESCRIPTOR_SCHEMA_VERSION, type ToolDescriptor } from "./descriptor.ts";
import { envelopeOf } from "./envelope.ts";
import { schemaProblems } from "./schema.ts";

/** The reviewed operations, from #73. An absent one is not usable, and neither is a disabled one. */
export interface OperationManifest {
  readonly digest: Sha256;
  get(id: string): OperationDescriptor | undefined;
}

/** Wraps the manifest of #73, whose own `get` throws for an operation that is off. */
export function manifestView(manifest: {
  readonly digest: Sha256;
  list(): readonly { readonly descriptor: OperationDescriptor }[];
}): OperationManifest {
  const known = new Map(manifest.list().map(({ descriptor }) => [descriptor.id, descriptor]));
  return { digest: manifest.digest, get: (id) => known.get(id) };
}

/** What discovery needs to know of a project's grant (#67). The host supplies it. */
export interface GrantView {
  readonly projectKey: string;
  readonly principalId: string;
  readonly environment: Environment;
  readonly allowedToolIds: ReadonlySet<string>;
  /** UTC instant. */
  readonly expiresAt: string;
  readonly revision: string;
}

export class RegistryError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`the tool registry is not valid:\n${problems.join("\n")}`);
    this.name = "RegistryError";
    this.problems = problems;
  }
}

/** Why a tool cannot be used. `null` means that nothing here stands in the way. */
export type Unavailable =
  | "not_granted"
  | "grant_expired"
  | "wrong_environment"
  | "withdrawn"
  | "operation_missing"
  | "operation_disabled";

export interface Tool {
  readonly descriptor: ToolDescriptor;
  readonly digest: Sha256;
  readonly checkInput: Check<Record<string, unknown>>;
  readonly checkOutput: Check<Record<string, unknown>>;
}

/** A tool as MCP `tools/list` names it. */
export interface ToolListing {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Schema;
  readonly outputSchema: Schema;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

export interface Capability {
  readonly tool: string;
  readonly version: number;
  readonly risk: ToolDescriptor["risk"];
  readonly approval: ToolDescriptor["approvalClass"];
  readonly state: "available" | "unavailable";
  readonly reason: Unavailable | null;
}

const SCOPES = new Set(["project", "account", "zone", "resource"]);
const KEYS = [
  "approvalClass",
  "description",
  "enabled",
  "id",
  "inputSchema",
  "localAlgorithm",
  "outputSchema",
  "risk",
  "schemaVersion",
  "scopeClass",
  "transportOpIds",
  "version",
].join();

const exceeds = (a: Risk, b: Risk) => RISKS.indexOf(a) > RISKS.indexOf(b);

/** Everything wrong with one descriptor, apart from what the manifest says of its operations. */
export function descriptorProblems(d: ToolDescriptor): string[] {
  const out: string[] = [];
  const need = (ok: boolean, what: string) => {
    if (!ok) out.push(what);
  };
  need(Object.keys(d).sort().join() === KEYS, "has missing or unknown fields");
  need(d.schemaVersion === DESCRIPTOR_SCHEMA_VERSION, "uses another descriptor version");
  // Clients prefix the name with the server's and cut or drop what is too long.
  need(/^[a-z][a-z0-9_]{0,47}$/.test(d.id), "id is not a short lower-case name");
  need(Number.isSafeInteger(d.version) && d.version > 0, "version is not a counting number");
  need(
    d.description.length > 0 && d.description.length <= 600 && !/[<>\p{Cc}]/u.test(d.description),
    "description is empty, long or carries markup",
  );
  need(RISKS.includes(d.risk), "risk is not known");
  need(SCOPES.has(d.scopeClass), "scope class is not known");
  need(typeof d.enabled === "boolean", "enabled is not true or false");
  need(
    (d.localAlgorithm === null) === d.transportOpIds.length > 0,
    "needs either upstream operations or a local algorithm",
  );
  need(new Set(d.transportOpIds).size === d.transportOpIds.length, "names an operation twice");
  need(d.approvalClass === approvalFor(d.risk), "approval class does not follow from the risk");
  for (const side of ["input", "output"] as const)
    for (const problem of schemaProblems(d[`${side}Schema`], side)) out.push(`${side}${problem}`);
  const properties = (d.inputSchema["properties"] ?? {}) as Record<string, unknown>;
  const required = (d.inputSchema["required"] ?? []) as readonly unknown[];
  need(
    "approvalRef" in properties === isMutation(d.risk) &&
      (!isMutation(d.risk) || (required.includes("approvalRef") && required.includes("planRef"))),
    "exactly the writes take a plan reference and an approval reference",
  );
  return out;
}

export class Registry {
  /** Changes with any descriptor or mapping. Approvals and scorecards are bound to it. */
  readonly revision: Sha256;
  readonly #tools = new Map<string, Tool>();
  readonly #manifest: OperationManifest;

  constructor(descriptors: readonly ToolDescriptor[], manifest: OperationManifest) {
    const problems: string[] = [];
    this.#manifest = manifest;
    for (const given of [...descriptors].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const found = descriptorProblems(given);
      if (this.#tools.has(given.id)) found.push("is registered twice");
      for (const id of given.transportOpIds) {
        const risk = manifest.get(id)?.risk;
        if (risk && exceeds(risk, given.risk))
          found.push(`is marked ${given.risk} but ${id} is ${risk}`);
      }
      if (found.length > 0) {
        problems.push(...found.map((what) => `${given.id}: ${what}`));
        continue;
      }
      // A copy, so that nobody can loosen a tool after it was checked.
      const descriptor = freeze(structuredClone(given));
      this.#tools.set(descriptor.id, {
        descriptor,
        digest: structuredDigest("cloudflare/tool-descriptor/v1", descriptor),
        checkInput: compileSchema(descriptor.inputSchema),
        checkOutput: compileSchema(descriptor.outputSchema, "malformed_response"),
      });
    }
    if (problems.length > 0) throw new RegistryError(problems);
    this.revision = structuredDigest("cloudflare/tool-registry/v1", {
      manifest: manifest.digest,
      tools: [...this.#tools.values()].map((t) => [t.descriptor.id, t.digest]),
    });
  }

  get manifestDigest(): Sha256 {
    return this.#manifest.digest;
  }

  get(id: string): Tool | undefined {
    return this.#tools.get(id);
  }

  tools(): readonly Tool[] {
    return [...this.#tools.values()];
  }

  /**
   * The one answer to whether a grant can use a tool now. Discovery and dispatch both ask it,
   * so a tool that is not listed cannot be called by name either.
   */
  availability(
    tool: Tool,
    grant: GrantView,
    environment: Environment,
    now: number,
  ): Unavailable | null {
    const { id, enabled, transportOpIds } = tool.descriptor;
    if (!grant.allowedToolIds.has(id)) return "not_granted";
    if (!(now < Date.parse(grant.expiresAt))) return "grant_expired";
    if (grant.environment !== environment) return "wrong_environment";
    if (!enabled) return "withdrawn";
    for (const op of transportOpIds) {
      const operation = this.#manifest.get(op);
      if (!operation) return "operation_missing";
      if (operation.disabledReason !== null) return "operation_disabled";
      // The manifest may have been refreshed since the tool was registered.
      if (exceeds(operation.risk, tool.descriptor.risk)) return "operation_disabled";
    }
    return null;
  }

  /** `tools/list` for one grant. */
  discover(grant: GrantView, environment: Environment, now: number): ToolListing[] {
    return this.tools()
      .filter((tool) => this.availability(tool, grant, environment, now) === null)
      .map(({ descriptor: d }) => ({
        name: d.id,
        description: d.description,
        inputSchema: d.inputSchema,
        outputSchema: envelopeOf(d.outputSchema),
        annotations: {
          readOnlyHint: !isMutation(d.risk),
          destructiveHint: d.risk === "DESTRUCTIVE" || d.risk === "HIGH",
          // Writes are never repeated blindly, so none of them claims that this is safe.
          idempotentHint: !isMutation(d.risk),
          openWorldHint: false,
        },
      }));
  }

  /** The granted tools, with the reason for each one that cannot be used. Others are left out. */
  capabilities(grant: GrantView, environment: Environment, now: number): Capability[] {
    return this.tools()
      .filter((tool) => grant.allowedToolIds.has(tool.descriptor.id))
      .map((tool) => {
        const reason = this.availability(tool, grant, environment, now);
        const { id, version, risk, approvalClass } = tool.descriptor;
        const state = reason === null ? "available" : "unavailable";
        return { tool: id, version, risk, approval: approvalClass, state, reason };
      });
  }
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
