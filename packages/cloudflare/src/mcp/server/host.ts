import { CursorSealer, type Clock, type HttpPort } from "../../core/contracts/index.ts";
import { CloudflareTransport } from "../../core/transport/index.ts";
import type { OperationManifest as Manifest } from "../../core/operations/index.ts";
import type { Identity } from "../../identity/policy/index.ts";
import type { IncidentPorts } from "../../signals/incidents/index.ts";
import { QueryBudget, type UsagePorts } from "../../signals/usage/index.ts";
import {
  CATALOGUE,
  manifestView,
  type OperationManifest as ToolManifest,
  Registry,
  type ToolDescriptor,
} from "../registry/index.ts";
import { CHANGE_TOOL_IDS, changeAdapters, withChanges } from "./changes.ts";
import {
  CONFIGURATION_TOOL_IDS,
  configurationAdapters,
  type ConfigurationHost,
  withConfigurations,
} from "./configurations.ts";
import { FINDING_TOOL_IDS, findingAdapters, type FindingsHost, withFindings } from "./findings.ts";
import type { ChangeHost } from "./plan-view.ts";
import type { ConnectorPorts } from "./connector.ts";
import { directoryOf, INVENTORY, inventoryAdapters, withInventory } from "./inventory.ts";
import type { Log } from "./log.ts";
import { HOST_MANIFEST, SIGNAL_TOOL_IDS, signalAdapters, withSignals } from "./signals.ts";

export interface HostParts {
  /** From `createIdentity`. It holds the grants, the policy, the vault and the receipts. */
  readonly identity: Identity;
  /** The same port that `identity` was made with. */
  readonly http: HttpPort;
  readonly clock: Clock;
  readonly log: Log;
  readonly random?: () => number;
  /** `HOST_MANIFEST` unless given. `identity` has to know the same operations. */
  readonly manifest?: Manifest;
  /**
   * Which parts a system has, for incident reports. Without it there is no system to report on.
   */
  readonly systemOf?: IncidentPorts["system"];
  /** Whether an account is the project's alone. Without it every account counts as shared. */
  readonly ownsAccount?: UsagePorts["ownsAccount"];
  /**
   * Which changes can be planned, and where the plans are kept. Without it nothing can be.
   * `identity` needs `PLAN_OPERATION` as a local operation.
   */
  readonly changes?: Pick<ChangeHost, "kinds" | "journal">;
  /**
   * Stored evidence, profile and findings. Without it no findings tool is offered. `identity`
   * needs `INSPECT` and `EVALUATE` of the findings engine as local operations.
   */
  readonly findings?: Pick<FindingsHost, "store" | "rules">;
  /**
   * Registered Wrangler files. Without it `validate_configuration` is not offered. `identity`
   * needs `REVIEW_OPERATIONS.validate` as a local operation.
   */
  readonly configurations?: Pick<ConfigurationHost, "store" | "zones" | "pinned">;
}

/** The provider allows few billing queries. */
const BILLING_QUERIES = 10;
const HOUR = 60 * 60 * 1000;

const toolsFor = (operations: Pick<ToolManifest, "get">) =>
  withConfigurations(
    withFindings(withChanges(withSignals(withInventory(CATALOGUE, operations), operations))),
  );
/** Every tool as the host registers it, with the schemas of what exists. */
export const HOST_TOOLS: readonly ToolDescriptor[] = toolsFor(manifestView(HOST_MANIFEST));

/** The tools that `connectorPorts` has an adapter for. */
export const CONNECTED: ReadonlySet<string> = new Set([
  ...INVENTORY.map((tool) => tool.name),
  ...SIGNAL_TOOL_IDS,
  ...CHANGE_TOOL_IDS,
  ...FINDING_TOOL_IDS,
  ...CONFIGURATION_TOOL_IDS,
]);

/**
 * Connects the parts of the other lanes. A credential stays between the vault, the broker and
 * the transport. Nothing here could read it, and there is no parameter for one.
 */
export function connectorPorts(parts: HostParts): ConnectorPorts {
  const { identity, http, clock, log, random } = parts;
  const manifest = parts.manifest ?? HOST_MANIFEST;
  const { grants, policy, broker, log: receipts } = identity;
  const cursors = new CursorSealer();
  const operations = manifestView(manifest);
  const client = new CloudflareTransport({
    ...{ manifest, http, clock, directory: grants, authorizer: policy },
    ...{ broker, audit: receipts, cursors },
    ...(random ? { random } : {}),
  });
  const known = new Map(manifest.list().map(({ descriptor }) => [descriptor.id, descriptor]));
  const directory = directoryOf(grants);
  const inventory = inventoryAdapters({
    ...{ client, directory, authorizer: policy, clock, cursors, operations: known },
  });
  const signals = signalAdapters(
    {
      ...{ client, clock, cursors, directory: grants },
      grantRevision: (context) => grants.view(context)?.revision ?? null,
      system: parts.systemOf ?? (() => null),
      ownsAccount: parts.ownsAccount ?? (() => false),
      budget: new QueryBudget(BILLING_QUERIES, HOUR),
    },
    (id) => known.has(id),
  );
  const changes = parts.changes
    ? changeAdapters({
        ...{ ...parts.changes, client, directory: grants, authorizer: policy },
        ...{ manifest, clock, evidenceClass: http.synthetic ? "synthetic" : "observed" },
      })
    : () => undefined;
  const findings = parts.findings
    ? findingAdapters({
        ...{ ...parts.findings, directory: grants, authorizer: policy, clock, cursors },
        changeKinds: parts.changes?.kinds.map(({ kind }) => kind) ?? [],
        evidenceClass: http.synthetic ? "synthetic" : "observed",
      })
    : () => undefined;
  const configurations = parts.configurations
    ? configurationAdapters({
        ...{ ...parts.configurations, directory: grants, authorizer: policy, clock },
        evidenceClass: http.synthetic ? "synthetic" : "observed",
      })
    : () => undefined;
  return {
    registry: new Registry(toolsFor(operations), operations),
    ...{ clock, log, audit: receipts },
    adapterFor: (toolId) =>
      inventory(toolId) ??
      signals(toolId) ??
      changes(toolId) ??
      findings(toolId) ??
      configurations(toolId),
    evidenceClass: http.synthetic ? "synthetic" : "observed",
    grant: (context) => grants.view(context),
    authorize: (query) => policy.authorizeTool(query),
  };
}
