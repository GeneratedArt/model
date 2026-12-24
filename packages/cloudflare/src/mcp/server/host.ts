import { CursorSealer, type Clock, type HttpPort } from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import { CloudflareTransport } from "../../core/transport/index.ts";
import type { Identity } from "../../identity/policy/index.ts";
import { CATALOGUE, manifestView, Registry } from "../registry/index.ts";
import type { ConnectorPorts } from "./connector.ts";
import { directoryOf, inventoryAdapters, withInventory } from "./inventory.ts";
import type { Log } from "./log.ts";

export interface HostParts {
  /** From `createIdentity`. It holds the grants, the policy, the vault and the receipts. */
  readonly identity: Identity;
  /** The same port that `identity` was made with. */
  readonly http: HttpPort;
  readonly clock: Clock;
  readonly log: Log;
  readonly random?: () => number;
}

/**
 * Connects the parts of the other lanes. A credential stays between the vault, the broker and
 * the transport. Nothing here could read it, and there is no parameter for one.
 */
export function connectorPorts({ identity, http, clock, log, random }: HostParts): ConnectorPorts {
  const { grants, policy, broker, log: receipts } = identity;
  const cursors = new CursorSealer();
  const operations = manifestView(MANIFEST);
  const client = new CloudflareTransport({
    ...{ manifest: MANIFEST, http, clock, directory: grants, authorizer: policy },
    ...{ broker, audit: receipts, cursors },
    ...(random ? { random } : {}),
  });
  const known = new Map(MANIFEST.list().map(({ descriptor }) => [descriptor.id, descriptor]));
  const directory = directoryOf(grants);
  const adapterFor = inventoryAdapters({
    ...{ client, directory, authorizer: policy, clock, cursors, operations: known },
  });
  return {
    registry: new Registry(withInventory(CATALOGUE, operations), operations),
    ...{ clock, log, adapterFor, audit: receipts },
    evidenceClass: http.synthetic ? "synthetic" : "observed",
    grant: (context) => grants.view(context),
    authorize: (query) => policy.authorizeTool(query),
  };
}
