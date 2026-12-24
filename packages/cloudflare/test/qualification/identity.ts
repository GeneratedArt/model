import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { sha256 } from "@generatedart/contracts";
import { PLAN_OPERATION, type StoredPlan } from "../../src/change/planner/index.ts";
import {
  type ApprovalUse,
  type AuditSink,
  type Clock,
  type Context,
  createContext,
  type HttpRequest,
  isMutation,
  type OperationDescriptor,
  type ResourceRef,
} from "../../src/core/contracts/index.ts";
import { MANIFEST } from "../../src/core/operations/index.ts";
import {
  type Envelope,
  type ProjectGrant,
  type Purpose,
  type ResourceMap,
  signedBytes,
} from "../../src/identity/grants/index.ts";
import { createIdentity, type Identity, requestDigest } from "../../src/identity/policy/index.ts";
import {
  accountByAlias,
  connectorClock,
  type MockCloudflare,
  MockHttpPort,
} from "../../src/qualification/mock/index.ts";
import {
  type Drill,
  type IdentityPorts,
  RecoveryBench,
} from "../../src/qualification/recovery/index.ts";

/** Keys exist only while a test runs. The package itself has no code that signs. */
function key(keyId: string, principalId: string, purposes: readonly Purpose[]) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    trusted: {
      ...{ keyId, principalId, purposes },
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    },
    seal: (kind: string, payload: unknown): Envelope => ({
      ...{ payload, keyId },
      signature: sign(null, signedBytes(kind, payload), privateKey).toString("base64"),
    }),
  };
}

const PRINCIPAL = "agent:fixture";

export const KEYS = {
  office: key("office", "grant-office", ["resource-map", "project-grant"]),
  operator: key("operator", "rosa", ["approval-operator"]),
  owner: key("owner", "omar", ["approval-owner"]),
  /** Holds every right in its own key ring, which nobody here trusts. */
  stranger: key("stranger", "mallory", ["approval-owner", "project-grant", "resource-map"]),
};

const OPERATIONS = [...MANIFEST.list().map(({ descriptor }) => descriptor), PLAN_OPERATION];

export const USES = { read: "alpha-read", "dev-write": "alpha-dev", high: "alpha-owner" } as const;
type Use = keyof typeof USES;
const useOf = ({ risk }: OperationDescriptor): Use =>
  !isMutation(risk) ? "read" : risk === "DEV_WRITE" ? "dev-write" : "high";

/** Names that the broker takes. The manifest has others, which is one of the open defects. */
export const isTaken = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9 :()/&_-]*$/u.test(name);
const permissionsOf = (needed: readonly OperationDescriptor[]): string[] =>
  [...new Set(needed.flatMap((one) => one.permissionCandidates))].filter(isTaken);

/** The real grants, broker, policy and activity log of all other lanes, on the mock provider. */
export class IdentityWorld {
  readonly identity: Identity;
  readonly #mock: MockCloudflare;
  readonly clock: Clock;
  readonly #tokens = new Map<string, string>();
  #revision = 0;
  isCurrent = true;

  constructor(mock: MockCloudflare) {
    this.#mock = mock;
    this.clock = connectorClock(mock);
    this.identity = createIdentity({
      ...{ path: ":memory:", clock: this.clock, http: new MockHttpPort(mock) },
      keys: [KEYS.office.trusted, KEYS.operator.trusted, KEYS.owner.trusted],
      // Whoever builds the connector has to add the local operation, or no plan can be made.
      manifest: (id) => OPERATIONS.find((descriptor) => descriptor.id === id),
      vault: {
        read: (name, generation) => {
          const token = this.#tokens.get(`${name}/${String(generation)}`);
          return token === undefined ? Promise.reject(new Error("no")) : Promise.resolve(token);
        },
      },
      planIsCurrent: () => Promise.resolve(this.isCurrent),
    });
  }

  at(seconds: number): string {
    return new Date(this.clock.now() + seconds * 1000).toISOString();
  }

  map(resources: ResourceMap["resources"], projectKey = "atlas", owner = "alpha"): void {
    const { alias, id, zones } = accountByAlias(owner);
    this.#revision += 1;
    const payload: ResourceMap = {
      ...{ schema: "resource-map/1", projectKey, revision: this.#revision },
      accounts: [{ alias, id }],
      zones: zones.map((zone) => ({ alias: zone.alias, accountAlias: alias, id: zone.id })),
      resources,
    };
    this.identity.grants.loadMap(KEYS.office.seal("resource-map", payload));
  }

  grant(over: Partial<ProjectGrant> & Pick<ProjectGrant, "principalId">): void {
    this.#revision += 1;
    const payload: ProjectGrant = {
      ...{ schema: "project-grant/1", projectKey: "atlas", role: "operator" },
      ...{ environment: "development", accountAlias: "alpha", accountTarget: true },
      ...{ zoneAliases: ["alpha-main"], resourceAliases: [], allowedToolIds: [] },
      allowedOperationIds: OPERATIONS.map(({ id }) => id),
      ...{ issuedAt: this.at(-60), expiresAt: this.at(7200), revision: this.#revision },
      ...over,
    };
    this.identity.grants.loadGrant(KEYS.office.seal("project-grant", payload));
  }

  #requests = 0;
  context(over: Partial<Context> = {}): Context {
    this.#requests += 1;
    return createContext({
      ...{ projectKey: "atlas", principalId: PRINCIPAL, environment: "development" },
      ...{ requestId: `req_access_${String(this.#requests)}`, deadline: this.at(60) },
      ...over,
    });
  }

  /** Registers a credential of the mock, checks it with the mock and puts it in use. */
  async credential(
    use: Use,
    generation = 1,
    over: { readonly projectKey?: string; readonly accountAlias?: string } = {},
    name: string = USES[use],
  ): Promise<void> {
    const { broker } = this.identity;
    const token = this.#mock.authorization(name, generation).replace("Bearer ", "");
    this.#tokens.set(`${name}/${String(generation)}`, token);
    if (generation === 1) {
      const needed = OPERATIONS.filter((one) => useOf(one) === use);
      broker.register({
        ...{ alias: name, projectKey: "atlas", environment: "development" },
        ...{ accountAlias: "alpha", use, tokenType: "account" },
        permissions: permissionsOf(needed),
        ...over,
      });
    }
    broker.stage(name, generation);
    const context = this.context({
      ...{ principalId: "keeper", projectKey: over.projectKey ?? "atlas" },
    });
    const { signal } = new AbortController();
    const { state, reasons } = await broker.verify(context, name, generation, signal);
    if (state !== "verified") throw new Error(`${name}: ${reasons.join()}`);
    broker.activate(name, generation);
  }

  /** A person signs this. `by` chooses who. */
  approve(
    use: Omit<ApprovalUse, "approvalRef">,
    requestDigests: readonly string[],
    by: keyof typeof KEYS = "owner",
  ): ApprovalUse {
    const approvalRef = `apr_${randomBytes(16).toString("hex")}`;
    const payload = {
      ...{ schema: "change-approval/1", approvalRef, binding: use.binding, requestDigests },
      approvedAt: this.at(-1),
    };
    this.identity.approvals.add(KEYS[by].seal("change-approval", payload));
    return { approvalRef, binding: use.binding };
  }
}

/** What a step sends, as the person who approves it would see it. */
export const digestOf = (operationId: string, { url, body }: HttpRequest): string =>
  requestDigest({ operationId, query: url.split("?")[1] ?? "", body });

const more = (kind: ResourceRef["kind"], alias: string): ResourceRef => ({
  ...{ kind, alias, scopeAlias: "alpha", environment: "development" },
});
const others: Readonly<Record<string, readonly ResourceRef[]>> = {
  "drill.storage": [more("d1_database", "drill-data"), more("r2_bucket", "drill-files")],
};

/** The drills again, with the real identity parts in place of the stand-ins. */
export class ConnectedBench extends RecoveryBench {
  /** Skips the first open defect, so that what lies behind it can be seen. */
  isForgiving = false;
  readonly world = new IdentityWorld(this.mock);
  #digests: readonly string[] = [];

  static async open(drill: Drill): Promise<ConnectedBench> {
    const bench = new ConnectedBench();
    await bench.rehearse(drill);
    const { world } = bench;
    const [zone] = accountByAlias("alpha").zones;
    const { target } = drill;
    // Something that is to be created has no ID yet.
    let path: { name: string; id: string }[] = [];
    if (target.kind === "zone_setting") path = [{ name: "setting_id", id: target.alias }];
    if (target.kind === "dns_record") {
      const record = bench.mock.store
        .listLatest("dns_record", "alpha", zone?.id ?? "")
        .find(({ document }) => document["name"] === zone?.name);
      const id = record?.document["id"];
      if (typeof id !== "string") throw new Error("the record is not in the fixture");
      path = [{ name: "dns_record_id", id }];
    }
    const targets = [target, ...(others[drill.kind.kind] ?? [])];
    world.map(targets.map((one) => ({ ...one, path })));
    world.grant({ principalId: PRINCIPAL, resourceAliases: targets.map(({ alias }) => alias) });
    world.grant({ principalId: "keeper" });
    for (const use of ["read", "dev-write", "high"] as const) await world.credential(use);
    return bench;
  }

  /** What the next approvals are for: the change, or the way back. */
  async rehearse(drill: Drill, way: "there" | "recovery" = "there"): Promise<void> {
    this.#digests = await rehearsed(drill, way);
  }

  protected override identity(): IdentityPorts {
    const { grants, policy, log, broker } = this.world.identity;
    const append: AuditSink["append"] = (event) =>
      log.append(event).catch((error: unknown) => {
        if (!this.isForgiving || event.kind !== "reconciliation") throw error;
        return { eventId: "evt_forgiven", digest: sha256("") };
      });
    return {
      ...{ directory: grants, authorizer: policy, approvals: policy, broker },
      audit: { append },
    };
  }

  /** One approval per plan, however often it is presented. */
  readonly #given = new Map<string, string>();
  override approve({ ref, plan }: StoredPlan) {
    const known = this.#given.get(ref);
    if (known !== undefined) return { planRef: ref, approvalRef: known };
    const use = { binding: approvalBinding(plan) };
    const { approvalRef } = this.world.approve(use, this.#digests);
    this.#given.set(ref, approvalRef);
    return { planRef: ref, approvalRef };
  }
}

const approvalBinding = (plan: StoredPlan["plan"]): ApprovalUse["binding"] => ({
  ...{ planDigest: plan.digest, projectKey: plan.projectKey, requestedBy: plan.requestedBy },
  ...{ environment: plan.environment, risk: plan.risk, expiresAt: plan.expiresAt },
  steps: plan.steps.map(({ operationId, target }) => ({ operationId, target })),
  ...{ policyRevision: plan.policyRevision, grantRevision: plan.grantRevision },
});

/** Learns the exact requests from a run with stand-ins. No part of the plan shows them yet. */
async function rehearsed(drill: Drill, way: "there" | "recovery"): Promise<readonly string[]> {
  const bench = new RecoveryBench();
  let stored = await bench.plan(drill);
  if (way === "recovery") stored = await bench.recovery((await bench.run(stored)).planRef);
  const digests: string[] = [];
  bench.onSend = (request) => {
    digests.push(digestOf(stored.plan.steps[digests.length]?.operationId ?? "", request));
  };
  await bench.run(stored);
  return digests;
}
