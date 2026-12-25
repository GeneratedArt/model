import {
  type Clock,
  CursorSealer,
  type HttpPort,
  type OperationDescriptor,
} from "../../core/contracts/index.ts";
import type { OperationManifest } from "../../core/operations/index.ts";
import { ActivityLog } from "../audit/log.ts";
import { idsInQuery } from "../broker/read.ts";
import { Broker, type Vault } from "../broker/broker.ts";
import { KeyRing, type TrustedKey } from "../grants/envelope.ts";
import { GrantRegistry } from "../grants/registry.ts";
import { IdentityStore } from "../grants/store.ts";
import { ApprovalStore } from "./approvals.ts";
import { Policy, type PolicyParts } from "./policy.ts";
import { FIXTURE_POLICY } from "./rules.ts";

export interface IdentityOptions {
  /** A private file outside every checkout. */
  readonly path: string;
  readonly keys: readonly TrustedKey[];
  /** The provider's operations (#73). */
  readonly manifest: OperationManifest;
  /** Those that run here and send nothing, such as `PLAN_OPERATION` of the planner (#83). */
  readonly localOperations: readonly OperationDescriptor[];
  readonly vault: Vault;
  readonly http: HttpPort;
  readonly clock: Clock;
  readonly planIsCurrent: PolicyParts["planIsCurrent"];
  readonly cursors?: CursorSealer;
}

/** Builds the parts so that they share one store, one clock and one policy. */
export function createIdentity(options: IdentityOptions) {
  const { path, manifest, localOperations, vault, http, clock, planIsCurrent, cursors } = options;
  const operations = new Map(manifest.list().map(({ descriptor }) => [descriptor.id, descriptor]));
  for (const one of localOperations) {
    if (one.transport !== "local" || operations.has(one.id)) {
      throw new TypeError(`${one.id} is not another local operation`);
    }
    operations.set(one.id, one);
  }
  const entries = new Map(manifest.list().map((entry) => [entry.descriptor.id, entry]));
  const namedInBody = (operationId: string) => {
    const entry = entries.get(operationId);
    if (entry === undefined) return [];
    if (entry.descriptor.transport === "graphql") return [...idsInQuery(entry).values()];
    return entry.body?.confine === undefined ? [] : [entry.body.confine.targetId];
  };
  const keys = new KeyRing(options.keys);
  const store = new IdentityStore(path);
  const grants = new GrantRegistry(store, keys, clock);
  const approvals = new ApprovalStore(store, keys, clock);
  const host = {
    approvals,
    evidenceClass: http.synthetic ? "synthetic" : "observed",
    signs: (operationId: string) => operations.get(operationId)?.dataClass !== "secret",
  } as const;
  const log = new ActivityLog(store, grants, clock, host, cursors ?? new CursorSealer());
  const policy = new Policy({
    ...{ store, grants, approvals, log, clock, planIsCurrent },
    ...{ manifest: (operationId: string) => operations.get(operationId), namedInBody },
    ...{ policy: FIXTURE_POLICY, synthetic: http.synthetic },
  });
  const broker = new Broker({ store, grants, policy, manifest, vault, http, clock });
  return {
    ...{ grants, approvals, log, policy, broker },
    close: () => {
      store.close();
    },
  };
}
export type Identity = ReturnType<typeof createIdentity>;
