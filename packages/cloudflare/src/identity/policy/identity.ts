import { type Clock, CursorSealer, type HttpPort } from "../../core/contracts/index.ts";
import { ActivityLog } from "../audit/log.ts";
import { Broker, type Vault } from "../broker/broker.ts";
import { KeyRing, type TrustedKey } from "../grants/envelope.ts";
import { GrantRegistry } from "../grants/registry.ts";
import { IdentityStore } from "../grants/store.ts";
import { ApprovalStore } from "./approvals.ts";
import { Policy, type PolicyParts } from "./policy.ts";
import { FIXTURE_POLICY, type Manifest } from "./rules.ts";

export interface IdentityOptions {
  /** A private file outside every checkout. */
  readonly path: string;
  readonly keys: readonly TrustedKey[];
  readonly manifest: Manifest;
  readonly vault: Vault;
  readonly http: HttpPort;
  readonly clock: Clock;
  readonly planIsCurrent: PolicyParts["planIsCurrent"];
  readonly cursors?: CursorSealer;
}

/** Builds the parts so that they share one store, one clock and one policy. */
export function createIdentity(options: IdentityOptions) {
  const { path, manifest, vault, http, clock, planIsCurrent, cursors } = options;
  const keys = new KeyRing(options.keys);
  const store = new IdentityStore(path);
  const grants = new GrantRegistry(store, keys, clock);
  const approvals = new ApprovalStore(store, keys, clock);
  const log = new ActivityLog(store, grants, clock, cursors ?? new CursorSealer());
  const policy = new Policy({
    ...{ store, grants, approvals, log, manifest, clock, planIsCurrent },
    ...{ policy: FIXTURE_POLICY, synthetic: http.synthetic },
  });
  const broker = new Broker({ store, grants, policy, vault, http, clock });
  return {
    ...{ grants, approvals, log, policy, broker },
    close: () => {
      store.close();
    },
  };
}
export type Identity = ReturnType<typeof createIdentity>;
