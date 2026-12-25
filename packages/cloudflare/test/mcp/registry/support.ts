import { sha256 } from "@generatedart/contracts";
import {
  type OperationDescriptor,
  type Outcome,
  parseDescriptor,
  type Provenance,
  succeed,
} from "../../../src/core/contracts/index.ts";
import {
  fixtureContext,
  fixtureProvenance,
  VirtualClock,
} from "../../../src/core/fixtures/index.ts";
import {
  CATALOGUE,
  type GrantView,
  type OperationManifest,
  type ToolDescriptor,
} from "../../../src/mcp/registry/index.ts";

export const clock = () => new VirtualClock();
export const NOW = new VirtualClock().now();
export const AT = new Date(NOW).toISOString();
export const context = fixtureContext;

/** A made-up operation record. It says nothing about the provider. */
export const operation = (
  id: string,
  edits: Partial<OperationDescriptor> = {},
): OperationDescriptor =>
  parseDescriptor({
    id,
    version: 1,
    transport: "rest",
    method: "GET",
    path: `/synthetic/${id}`,
    scope: "account",
    targetKind: null,
    risk: "READ",
    dataClass: "metadata",
    pagination: { mode: "single", maxPageSize: null },
    permissionCandidates: ["Synthetic Read"],
    entitlement: null,
    sourceRevision: "0".repeat(40),
    disabledReason: null,
    ...edits,
  });

export function manifest(
  edits: Record<string, Partial<OperationDescriptor> | null> = {},
  name = "synthetic-1",
): OperationManifest {
  const records = new Map<string, OperationDescriptor>();
  for (const id of new Set(CATALOGUE.flatMap((d) => d.transportOpIds))) {
    const edit = edits[id];
    if (edit !== null) records.set(id, operation(id, edit));
  }
  return { digest: sha256(name), get: (id) => records.get(id) };
}

export const grant = (tools: readonly string[], edits: Partial<GrantView> = {}): GrantView => ({
  projectKey: "atlas",
  principalId: "agent:fixture",
  environment: "development",
  allowedToolIds: new Set(tools),
  expiresAt: "2026-01-01T01:00:00.000Z",
  revision: "grant-1",
  ...edits,
});
/** What policy answers when it allows. */
export const allows = async () => ({
  allowed: true,
  reason: "test",
  policyRevision: "policy-1",
  grantRevision: "grant-1",
});
export const everything = grant(CATALOGUE.map((d) => d.id));

export const provenance = (edits: Partial<Provenance> = {}): Provenance =>
  fixtureProvenance({ id: "accounts.get", version: 1 }, { requests: 1, ...edits });
export const answer = (data: unknown): Outcome<unknown> => succeed(data, provenance());

export const account = {
  alias: "main",
  kind: "account",
  name: "Example",
  state: "observed",
  observedAt: AT,
};

export const named = (id: string): ToolDescriptor =>
  structuredClone(CATALOGUE.find((d) => d.id === id)!);
