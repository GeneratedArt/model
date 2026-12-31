import { canonicalize, isPlainObject, isTimestamp, type Sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  fail,
  HttpFailure,
  parseResourceRef,
  refKey,
  requireContext,
  type Context,
  type HttpPort,
  type OperationCall,
  type OperationClient,
  type Outcome,
} from "../core/contracts/index.ts";
import { MANIFEST, type ManifestEntry } from "../core/operations/index.ts";
import { CloudflareTransport, type TransportPorts } from "../core/transport/index.ts";
import { buildRequest, plainCopy, REST_ROOT } from "../core/transport/request.ts";
import { pathOwner } from "../core/transport/verify.ts";
import { verifyDispatch } from "../identity/origin/index.ts";
import {
  type Decision,
  Guard,
  planCertification,
  planProblems,
  type StopRule,
  type TokenFacts,
} from "../qualification/certification/index.ts";

// Each accepted operation has a response relationship that the host can independently check.
const RESPONSES = new Map([
  [
    "d1.databases.get",
    {
      slot: "database_id",
      field: "uuid",
      fields: [
        "created_at",
        "version",
        "jurisdiction",
        "num_tables",
        "file_size",
        "read_replication",
      ],
    },
  ],
  [
    "d1.databases.list",
    { slot: "database_id", field: "uuid", fields: ["created_at", "version", "jurisdiction"] },
  ],
  [
    "r2.buckets.get",
    {
      slot: "bucket_name",
      field: "name",
      fields: ["creation_date", "location", "storage_class", "jurisdiction"],
    },
  ],
]);
const API_ORIGIN = new URL(REST_ROOT).origin;
const OUTBOUND_HEADERS = new Set(["accept", "authorization"]);
const checkedPorts = new WeakSet<HttpPort>();

export interface ReadHostPorts extends Omit<TransportPorts, "http" | "limits"> {
  readonly http: HttpPort;
  /** Trusted operator lookup. The opaque credential is handled separately by the broker. */
  readonly attest: (planDigest: Sha256) => Promise<{
    decision: Decision;
    token: TokenFacts & { readonly generation: string; readonly grantRef: string };
  } | null>;
}

export interface ReadHostConfig {
  readonly mode?: "synthetic" | "approved";
  readonly scope: unknown;
  readonly revision: string;
  readonly preparedBy: string;
  /** Independent operator selection of exactly this reviewed revision. */
  readonly approvedManifest: Sha256;
  readonly credentialGeneration: string;
}

/** No fetch or broker access. Safe to present to a host operator before requesting approval. */
export function preflightReadHost(config?: ReadHostConfig) {
  if (config === undefined) return { state: "disabled" } as const;
  try {
    const plan = planCertification(plainCopy(config.scope), config);
    if (
      !/^[0-9a-f]{40}$/.test(config.revision) ||
      config.preparedBy === "" ||
      config.credentialGeneration === ""
    )
      return { state: "invalid_scope" } as const;
    if (
      plan.scope.mode !== "real_read" ||
      plan.scope.accounts.length !== 1 ||
      plan.scope.environment === "production" ||
      plan.scope.grant.permissions.some(
        (name) =>
          !/\bread(?:-only)?\b/i.test(name) ||
          /\b(?:write|edit|admin|all|manage|full)\b/i.test(name),
      )
    )
      return { state: "unsupported_scope" } as const;
    if (plan.manifestDigest !== config.approvedManifest || planProblems(plan).length !== 0)
      return { state: "manifest_or_permissions_mismatch" } as const;
    if (plan.operations.some(({ id, method }) => method !== "GET" || !RESPONSES.has(id)))
      return { state: "unsupported_operation" } as const;
    return { state: "reviewable", plan } as const;
  } catch (error) {
    const unavailable = error instanceof ConnectorError && error.code === "operation_disabled";
    return { state: unavailable ? "disabled_operation" : "invalid_scope" } as const;
  }
}

/** The client is for trusted typed inventory adapters. Never expose raw calls as an MCP tool. */
export function openReadHost(
  config: ReadHostConfig,
  caller: Context,
  ports: ReadHostPorts,
): OperationClient {
  requireContext(caller);
  const checked = preflightReadHost(config);
  if (checked.state !== "reviewable") throw new ConnectorError("operation_disabled", checked.state);
  const { plan } = checked;
  const { scope } = plan;
  const { directory, clock, manifest, http, attest } = ports;
  const approved = config.approvedManifest;
  const generation = config.credentialGeneration;
  const mode = config.mode ?? "synthetic";
  if (
    (mode !== "synthetic" && (mode as unknown) !== "approved") ||
    http.synthetic !== (mode === "synthetic") ||
    (mode === "approved" && !checkedPorts.has(http)) ||
    caller.projectKey !== scope.projectKey ||
    caller.environment !== scope.environment
  )
    throw new ConnectorError("policy_denied", "the host scope does not match the caller");
  const [accountAlias = ""] = scope.accounts;
  const account = directory.resolve(caller, {
    kind: "account",
    alias: accountAlias,
    scopeAlias: accountAlias,
    environment: scope.environment,
  });
  const accountId = account?.pathIds["account_id"];
  if (accountId === undefined || account?.grantRevision !== scope.grant.revision)
    throw new ConnectorError("policy_denied", "the account is not granted");

  const matchesCaller = (context: Context) =>
    context.projectKey === caller.projectKey &&
    context.environment === caller.environment &&
    context.principalId === caller.principalId;
  const access = async (): Promise<StopRule | null> => {
    const now = clock.now();
    if (now < Date.parse(scope.window.from) || now >= Date.parse(scope.window.until))
      return "outside_window";
    const facts = await attest(plan.digest).catch(() => null);
    if (
      facts === null ||
      facts.decision.by === plan.preparedBy ||
      facts.decision.by === "" ||
      facts.decision.planDigest !== plan.digest ||
      !isTimestamp(facts.decision.expiresAt) ||
      Date.parse(facts.decision.expiresAt) <= clock.now()
    )
      return "approval_withdrawn";
    if (clock.now() >= Date.parse(scope.window.until)) return "outside_window";
    if (facts.token.status !== "active") return "token_not_active";
    if (facts.token.accountAlias !== accountAlias) return "wrong_account";
    if (
      facts.token.grantRevision !== scope.grant.revision ||
      facts.token.grantRef !== scope.grant.ref
    )
      return "grant_changed";
    if (facts.token.generation !== generation) return "token_not_active";
    if (
      !scope.grant.permissions.every((permission) => facts.token.permissions.includes(permission))
    )
      return "permission_missing";
    return facts.token.permissions.every((permission) =>
      scope.grant.permissions.includes(permission),
    )
      ? null
      : "permission_too_wide";
  };

  const resolve = (context: Context, entry: ManifestEntry, target: OperationCall["target"]) => {
    const found = directory.resolve(context, target);
    const owner = directory.resolve(context, pathOwner(entry, target));
    if (
      target.scopeAlias !== accountAlias ||
      target.environment !== scope.environment ||
      found?.grantRevision !== scope.grant.revision ||
      owner?.grantRevision !== scope.grant.revision ||
      owner.pathIds["account_id"] !== accountId
    )
      throw new ConnectorError("policy_denied", "the target is not granted");
    return owner;
  };
  const samples = new Map(
    scope.samples.map(({ operationId, target, limit }) => {
      const entry = MANIFEST.get(operationId);
      const origin = verifyDispatch(manifest, approved, entry.descriptor);
      if (origin.state !== "verified")
        throw new ConnectorError("operation_disabled", "operation origin mismatch");
      const ref = parseResourceRef({
        kind: target.kind,
        alias: target.alias,
        scopeAlias: target.scope,
        environment: scope.environment,
      });
      const owner = resolve(caller, origin.entry, ref);
      const address = buildRequest({ entry: origin.entry, pathIds: owner.pathIds, params: {} });
      const key = canonicalize([operationId, refKey(ref)]);
      return [key, { limit, entry: origin.entry, path: new URL(address.url).pathname }] as const;
    }),
  );
  const paths = new Set([...samples.values()].map(({ path }) => path));
  if (samples.size !== scope.samples.length)
    throw new ConnectorError("invalid_request", "duplicate target approval");
  const guard = new Guard(scope, [accountId], access, () => {
    guard.close();
  });
  const guarded = guard.wrap(http);
  const client = new CloudflareTransport({
    ...ports,
    limits: {
      concurrency: 2,
      requests: 6,
      attempts: 2,
      requestMs: 5_000,
      waitMs: 2_000,
      responseBytes: 512 * 1024,
    },
    broker: {
      acquire: async (context, descriptor) => {
        if ((await access()) !== null)
          throw new ConnectorError("policy_denied", "host approval is unavailable");
        const lease = await ports.broker.acquire(context, descriptor);
        if (lease.generation !== generation)
          throw new ConnectorError("credential_unavailable", "credential generation changed");
        return lease;
      },
    },
    http: {
      synthetic: http.synthetic,
      send: (request, signal) => {
        const address = new URL(request.url);
        if (
          request.method !== "GET" ||
          request.body !== null ||
          address.username !== "" ||
          address.password !== "" ||
          address.hash !== "" ||
          address.origin !== API_ORIGIN ||
          !paths.has(address.pathname) ||
          signal.aborted
        )
          throw new HttpFailure(false);
        return guarded.send(request, signal);
      },
    },
  });
  return {
    async read<T>(
      context: Context,
      supplied: OperationCall,
      signal?: AbortSignal,
    ): Promise<Outcome<T>> {
      let outcome: Outcome<unknown> | undefined;
      try {
        requireContext(context);
        if (!matchesCaller(context)) throw new ConnectorError("policy_denied", "caller mismatch");
        const call = plainCopy(supplied);
        const target = parseResourceRef(call.target);
        const sample = samples.get(canonicalize([call.operationId, refKey(target)]));
        if (sample === undefined)
          throw new ConnectorError("operation_disabled", "operation or target is not approved");
        if (
          call.params !== undefined &&
          (!isPlainObject(call.params) || Object.keys(call.params).length !== 0)
        )
          throw new ConnectorError("invalid_request", "additional filters are not approved");
        if (
          sample.limit !== null &&
          (!Number.isInteger(call.limit) || (call.limit ?? 0) > sample.limit)
        )
          throw new ConnectorError("invalid_request", "page size is not approved");
        const current = resolve(context, sample.entry, target);
        if (
          sample.path !==
          new URL(buildRequest({ entry: sample.entry, pathIds: current.pathIds, params: {} }).url)
            .pathname
        )
          throw new ConnectorError("policy_denied", "target mapping changed");
        if ((await access()) !== null)
          throw new ConnectorError("policy_denied", "host approval is unavailable");
        outcome = await client.read(context, call, signal);
        if (outcome.status !== "ok" && outcome.status !== "partial")
          return { ...outcome, provenance: { ...outcome.provenance, providerRequestId: null } };
        if (outcome.provenance.manifestDigest !== approved || (await access()) !== null)
          throw new ConnectorError("policy_denied", "host approval changed");
        const final = resolve(context, sample.entry, target);
        if (canonicalize(current.pathIds) !== canonicalize(final.pathIds))
          throw new ConnectorError("policy_denied", "target mapping changed");
        const response = RESPONSES.get(call.operationId);
        if (response === undefined)
          throw new ConnectorError("operation_disabled", "no response policy");
        const row = (value: unknown) => {
          if (
            !isPlainObject(value) ||
            typeof value[response.field] !== "string" ||
            (Object.hasOwn(value, "account_id") && value["account_id"] !== accountId)
          )
            throw new ConnectorError("malformed_response", "response identity mismatch");
          return value;
        };
        const project = (value: Record<string, unknown>) =>
          Object.fromEntries(
            [response.field, ...response.fields].flatMap<readonly [string, unknown]>((key) => {
              const item = value[key];
              if (key === "read_replication" && isPlainObject(item)) {
                const mode = item["mode"];
                return mode === "auto" || mode === "disabled" ? [[key, { mode }]] : [];
              }
              return typeof item === "number" ||
                (typeof item === "string" && /^[A-Za-z0-9._:+-]{1,128}$/.test(item))
                ? [[key, item]]
                : [];
            }),
          );
        let data: unknown;
        if (sample.limit === null) {
          const value = row(outcome.data);
          if (value[response.field] !== final.pathIds[response.slot])
            throw new ConnectorError("malformed_response", "response identity mismatch");
          data = project(value);
        } else {
          if (!Array.isArray(outcome.data))
            throw new ConnectorError("malformed_response", "expected a list");
          const granted = new Map<string, Record<string, unknown>>();
          for (const value of (outcome.data as unknown[]).map(row)) {
            const id = String(value[response.field]);
            const ref = directory.aliasOf(context, "d1_database", accountAlias, id);
            if (
              ref !== null &&
              directory.resolve(context, ref)?.grantRevision === scope.grant.revision
            ) {
              if (granted.has(id))
                throw new ConnectorError("malformed_response", "duplicate response identity");
              granted.set(id, project(value));
            }
          }
          data = [...granted.values()];
        }
        return {
          ...outcome,
          data: data as T,
          provenance: {
            ...outcome.provenance,
            providerRequestId: null,
            coverage: {
              ...outcome.provenance.coverage,
              items: Array.isArray(data) ? data.length : 1,
              pages: null,
            },
          },
        };
      } catch (error) {
        const safe =
          error instanceof ConnectorError
            ? error
            : new ConnectorError("invalid_request", "read was refused");
        return fail(safe, {
          ...(outcome?.provenance ?? {
            operationId: "host.read",
            operationVersion: 1,
            manifestDigest: null,
            evidenceClass: "synthetic",
            observedAt: new Date(clock.now()).toISOString(),
            requests: 0,
          }),
          coverage: { complete: false, items: null, pages: null, missing: [safe.code] },
          providerRequestId: null,
        });
      }
    },
  };
}

/** For injected fetch only. The caller must provide a reviewed broker and a separate approval. */
export function readonlyHttps(fetchOne: typeof fetch, synthetic = true): HttpPort {
  const port: HttpPort = {
    synthetic,
    async send(request, signal) {
      const url = URL.parse(request.url);
      if (
        url === null ||
        request.method !== "GET" ||
        request.body !== null ||
        url.origin !== API_ORIGIN ||
        !url.pathname.startsWith("/client/v4/") ||
        /%(?:2f|5c|2e|25)/i.test(url.pathname) ||
        url.hash !== "" ||
        url.username !== "" ||
        url.password !== "" ||
        signal.aborted ||
        Object.keys(request.headers).some((name) => !OUTBOUND_HEADERS.has(name.toLowerCase()))
      )
        throw new HttpFailure(false);
      try {
        const response = await fetchOne(url, {
          method: "GET",
          headers: request.headers,
          redirect: "manual",
          signal,
        });
        if (
          response.redirected ||
          response.type === "opaqueredirect" ||
          (response.url !== "" && response.url !== url.href)
        )
          throw new HttpFailure(true);
        return {
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: (async function* () {
            if (response.body === null) return;
            const reader = response.body.getReader();
            try {
              for (;;) {
                const item = await reader.read();
                if (item.done) return;
                yield item.value;
              }
            } finally {
              await reader.cancel().catch(() => undefined);
              reader.releaseLock();
            }
          })(),
        };
      } catch {
        throw new HttpFailure(true);
      }
    },
  };
  checkedPorts.add(port);
  return Object.freeze(port);
}
