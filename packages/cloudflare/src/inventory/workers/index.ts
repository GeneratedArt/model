import { sha256 } from "@generatedart/contracts";
import { ConnectorError, type ResourceKind, type ResourceRef } from "../../index.ts";
import {
  accountRef,
  ALIAS,
  allRows,
  defineTool,
  dig,
  findGranted,
  findOne,
  flag,
  given,
  handle,
  instant,
  integer,
  LIST_PROPERTIES,
  listGranted,
  type ListInput,
  type ListSpec,
  listOf,
  listRows,
  oneOf,
  opaque,
  optional,
  percentage,
  manifestReads,
  proposedRead,
  reference,
  refOf,
  rows,
  type Session,
  type Shape,
  shape,
  text,
  word,
} from "../graph/index.ts";

const PLATFORM = ["ai", "analytics_engine", "assets", "browser", "images", "version_metadata"];
const SECRETS = ["secret_text", "secret_key", "secrets_store_secret"];
const VARIABLES = ["plain_text", "json"];

export const WORKER_OPERATIONS = [
  ...manifestReads(
    "workers.scripts.list",
    "workers.settings.get",
    "workers.schedules.get",
    "workers.versions.list",
    "workers.deployments.list",
    "workers.domains.list",
    "workers.routes.list",
    "workers.builds.list",
    "pages.projects.list",
    "pages.deployments.list",
  ),
  proposedRead(
    "workers.scripts.source",
    "/accounts/{account_id}/workers/scripts/{script_name}",
    "worker",
    "Workers Scripts Read",
  ),
];

const workerFields = {
  createdAt: optional({ ...instant, path: "created_on" }),
  modifiedAt: optional({ ...instant, path: "modified_on" }),
  compatibilityDate: optional({ ...word, path: "compatibility_date" }),
  handlers: optional(listOf(word)),
  hasAssets: optional({ ...flag, path: "has_assets" }),
  lastDeployedFrom: optional({
    ...oneOf("api", "wrangler", "terraform", "dash", "workersci"),
    path: "last_deployed_from",
  }),
};
const buildsId = oneOf("matches", "differs", "not_granted");
const workerSummary = shape({ ref: reference, ...workerFields, buildsId });
export type WorkerSummary = Shape<{ ref: typeof reference } & typeof workerFields> & {
  /** Whether the grant's Builds ID is the tag of this Worker. The tag itself is not shown. */
  buildsId: "matches" | "differs" | "not_granted" | "unknown";
};

/**
 * Builds knows a Worker by its tag. The grant names that as a `worker_build` with an alias of its
 * own, whose entries hold the Worker's `script_name` as well.
 */
function buildOf({ host, context }: Session, worker: ResourceRef): Build | null {
  const { directory } = host;
  const script = directory.resolve(context, worker)?.pathIds["script_name"];
  const found = directory.granted(context, "worker_build", worker.scopeAlias).flatMap((ref) => {
    const ids = directory.resolve(context, ref)?.pathIds;
    const tag = ids?.["external_script_id"];
    return script !== undefined && ids?.["script_name"] === script && tag !== undefined
      ? [{ ref, tag }]
      : [];
  });
  return found.length === 1 ? (found[0] ?? null) : null;
}
interface Build {
  ref: ResourceRef;
  tag: string;
}

const scriptList = (session: Session, accountAlias: string): ListSpec<WorkerSummary> => ({
  operationId: "workers.scripts.list",
  target: accountRef(session.context, accountAlias),
  kind: "worker",
  scopeAlias: accountAlias,
  rows,
  idPath: "id",
  read: (item, ref) => {
    const granted = buildOf(session, ref)?.tag;
    const tag = dig(item, "tag");
    return {
      ref,
      ...shape(workerFields).read(item),
      buildsId:
        granted === undefined
          ? "not_granted"
          : typeof tag !== "string"
            ? "unknown"
            : tag === granted
              ? "matches"
              : "differs",
    };
  },
});

export const listWorkers = defineTool<ListInput & { accountAlias: string }, WorkerSummary[]>({
  name: "list_workers",
  description: "Lists the granted Workers of one account.",
  operations: ["workers.scripts.list"],
  properties: { accountAlias: ALIAS, ...LIST_PROPERTIES },
  required: ["accountAlias"],
  output: listOf(workerSummary),
  run: (session, { accountAlias, ...asked }) =>
    listGranted(session, scriptList(session, accountAlias), asked),
});

const MAX_SOURCE_BYTES = 1_048_576;
const source = shape({ sha256: text(/^sha256:[0-9a-f]{64}$/, 71), bytes: integer() });

/** The digest is enough to compare a deployed script with a build. The text is never returned. */
export const getWorker = defineTool<
  { workerAlias: string; includeSource?: boolean },
  { worker: WorkerSummary; source: { sha256: string; bytes: number } | null }
>({
  name: "get_worker",
  description: "Describes one Worker. The digest of its source needs a separate permission.",
  operations: ["workers.scripts.list", "workers.scripts.source"],
  properties: { workerAlias: ALIAS, includeSource: { type: "boolean" } },
  required: ["workerAlias"],
  output: shape({ worker: workerSummary, source: optional(source) }),
  run: async (session, { workerAlias, includeSource = false }) => {
    const ref = findGranted(session, "worker", workerAlias);
    const worker = await findOne(session, scriptList(session, ref.scopeAlias), ref);
    const digest = includeSource
      ? await session.part("source", async () => {
          const { data } = await session.read("workers.scripts.source", ref);
          if (typeof data !== "string") throw new ConnectorError("malformed_response", "source");
          const bytes = Buffer.byteLength(data);
          if (bytes > MAX_SOURCE_BYTES) throw new ConnectorError("response_too_large", "source");
          return { sha256: sha256(data), bytes };
        })
      : null;
    return { data: { worker, source: digest }, items: 1 };
  },
});

/** Binding types with a target, and where the answer puts the target's ID or name. */
const TARGETS: Record<string, { kind: ResourceKind; id?: string[]; name?: string[] }> = {
  d1: { kind: "d1_database", id: ["database_id", "id"] },
  kv_namespace: { kind: "kv_namespace", id: ["namespace_id"] },
  r2_bucket: { kind: "r2_bucket", id: ["bucket_name"] },
  queue: { kind: "queue", name: ["queue_name"] },
  durable_object_namespace: { kind: "durable_object_namespace", id: ["namespace_id"] },
  service: { kind: "worker", id: ["service"] },
  vectorize: { kind: "vectorize_index", id: ["index_name"] },
  workflow: { kind: "workflow", id: ["workflow_name"] },
};

const bindingName = text(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/);
const binding = shape({
  name: bindingName,
  type: oneOf(...Object.keys(TARGETS), ...PLATFORM),
  target: optional(reference),
  /** `not_granted` hides which resource it is. `missing` means the answer names none. */
  targetState: oneOf("granted", "not_granted", "missing", "none"),
});
export interface Binding {
  name: string;
  type: string;
  target: ResourceRef | null;
  targetState: "granted" | "not_granted" | "missing" | "none" | "unknown";
}

function readBinding(session: Session, scopeAlias: string, item: unknown): Binding {
  const name = bindingName.read(dig(item, "name"));
  const type = dig(item, "type");
  if (typeof type !== "string") throw new ConnectorError("malformed_response", "binding type");
  const known = Object.hasOwn(TARGETS, type) ? TARGETS[type] : undefined;
  if (known === undefined) {
    const platform = PLATFORM.includes(type);
    return {
      name,
      type: platform ? type : "unknown",
      target: null,
      targetState: platform ? "none" : "unknown",
    };
  }
  const { host, context } = session;
  const pick = (paths: string[] = []) => {
    const value = paths.map((path) => dig(item, path)).find((v) => typeof v === "string");
    return value === "" ? undefined : value;
  };
  const id = pick(known.id);
  const label = pick(known.name);
  const target =
    typeof label === "string"
      ? host.directory.aliasOfName(context, known.kind, scopeAlias, label)
      : refOf(session, known.kind, scopeAlias, id);
  const state =
    target !== null
      ? "granted"
      : id === undefined && label === undefined
        ? "missing"
        : "not_granted";
  return { name, type, target, targetState: state };
}

const pattern = text(/^[A-Za-z0-9*._:/-]{1,256}$/, 256);
const cron = text(/^[A-Za-z0-9*,/#? -]{1,64}$/, 64);
const configuration = shape({
  ref: reference,
  compatibilityDate: optional(word),
  compatibilityFlags: listOf(word),
  bindings: listOf(binding),
  /** Cron expressions. Null when they could not be read. */
  crons: optional(listOf(cron)),
  /** Names of plain variables. Values are never returned. */
  variables: listOf(bindingName),
  /** How many secrets are bound. Neither names nor values are returned. */
  secrets: integer(),
  routes: optional(listOf(shape({ zone: reference, pattern }))),
  domains: optional(listOf(shape({ zone: reference, hostname: pattern, enabled: optional(flag) }))),
});
export interface WorkerConfiguration {
  ref: ResourceRef;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  bindings: Binding[];
  crons: string[] | null;
  variables: string[];
  secrets: number;
  routes: { zone: ResourceRef; pattern: string }[] | null;
  domains: { zone: ResourceRef; hostname: string; enabled: boolean | null }[] | null;
}

export const getWorkerConfiguration = defineTool<{ workerAlias: string }, WorkerConfiguration>({
  name: "get_worker_configuration",
  description: "Describes a Worker's settings, bindings, routes and domains, without any value.",
  operations: [
    "workers.settings.get",
    "workers.schedules.get",
    "workers.routes.list",
    "workers.domains.list",
  ],
  properties: { workerAlias: ALIAS },
  required: ["workerAlias"],
  output: configuration,
  run: async (session, { workerAlias }) => {
    const ref = findGranted(session, "worker", workerAlias);
    const { script_name: script } = session.require(ref);
    const { data } = await session.read("workers.settings.get", ref);
    const bindings: Binding[] = [];
    const variables: string[] = [];
    let secrets = 0;
    for (const item of rows(data, "bindings")) {
      const type = dig(item, "type");
      if (typeof type === "string" && SECRETS.includes(type)) {
        secrets++;
        continue;
      }
      await session.part("binding", () => {
        if (typeof type === "string" && VARIABLES.includes(type)) {
          variables.push(bindingName.read(dig(item, "name")));
        } else {
          bindings.push(readBinding(session, ref.scopeAlias, item));
        }
        return Promise.resolve();
      });
    }

    const crons = await session.part("schedules", async () => {
      const reply = await session.read("workers.schedules.get", ref);
      if (!reply.complete) {
        throw new ConnectorError("provider_unavailable", "the list could not be read to its end");
      }
      return rows(reply.data, "schedules").map((item) => cron.read(dig(item, "cron")));
    });

    const { host, context } = session;
    let routes: WorkerConfiguration["routes"] = null;
    const zones = host.directory.granted(context, "zone", ref.scopeAlias);
    if (zones.length === 0) session.miss("routes", "no zone is granted");
    for (const zone of zones) {
      const found = await session.part(`routes of zone/${zone.alias}`, async () =>
        (await allRows(session, "workers.routes.list", zone, rows))
          .filter((item) => dig(item, "script") === script)
          .map((item) => ({ zone, pattern: pattern.read(dig(item, "pattern")) })),
      );
      if (found !== null) routes = [...(routes ?? []), ...found];
    }
    const domains = await session.part("domains", async () => {
      const account = accountRef(context, ref.scopeAlias);
      const listed = await allRows(session, "workers.domains.list", account, rows);
      return listed
        .filter((item) => dig(item, "service") === script)
        .flatMap((item) => {
          const zone = refOf(session, "zone", ref.scopeAlias, dig(item, "zone_id"));
          if (zone === null) {
            session.miss("domain", "its zone is not granted");
            return [];
          }
          const enabled = optional(flag).read(dig(item, "enabled"));
          return [{ zone, hostname: pattern.read(dig(item, "hostname")), enabled }];
        });
    });
    return {
      data: {
        ref,
        compatibilityDate: optional(word).read(dig(data, "compatibility_date")),
        compatibilityFlags: (
          optional(listOf(word)).read(dig(data, "compatibility_flags")) ?? []
        ).toSorted(),
        bindings,
        crons: crons?.toSorted() ?? null,
        variables: variables.toSorted(),
        secrets,
        routes,
        domains,
      },
      items: 1,
    };
  },
});

const DEPLOYED_FROM = ["api", "wrangler", "terraform", "dash", "workersci"] as const;
const servedVersion = shape({
  /** Stands for the provider's version ID. */
  version: handle,
  /** Null when the version is not among the newest ones that were read. */
  number: optional(integer(1)),
  percentage,
  source: optional(oneOf(...DEPLOYED_FROM)),
});
const deployment = shape({
  deployment: handle,
  /** The newest deployment is the one that serves traffic. */
  active: flag,
  createdAt: instant,
  source: optional(oneOf(...DEPLOYED_FROM)),
  strategy: oneOf("percentage"),
  versions: listOf(servedVersion),
  /** `inconsistent` when the shares do not add up to 100. */
  traffic: oneOf("complete", "inconsistent"),
  /** The provider does not say which commit a version was built from. */
  commit: given<null>({ type: "null" }),
});
export type WorkerDeployment = ReturnType<typeof deployment.read>;

export const inspectWorkerDeployment = defineTool<
  Pick<ListInput, "limit" | "cursor"> & { workerAlias: string },
  { ref: ResourceRef; deployments: WorkerDeployment[] }
>({
  name: "inspect_worker_deployment",
  description: "Shows which versions of a Worker receive traffic now and did before.",
  operations: ["workers.deployments.list", "workers.versions.list"],
  properties: {
    workerAlias: ALIAS,
    limit: LIST_PROPERTIES.limit,
    cursor: LIST_PROPERTIES.cursor,
  },
  required: ["workerAlias"],
  output: shape({ ref: reference, deployments: listOf(deployment) }),
  run: async (session, { workerAlias, ...asked }) => {
    const ref = findGranted(session, "worker", workerAlias);
    const numbers = new Map<unknown, { number: unknown; source: unknown }>();
    await session.part("version numbers", async () => {
      const { data } = await session.read("workers.versions.list", ref);
      for (const item of rows(data)) {
        numbers.set(dig(item, "id"), {
          number: dig(item, "number"),
          source: dig(item, "metadata.source"),
        });
      }
    });
    const { data, ...rest } = await listRows(
      session,
      {
        operationId: "workers.deployments.list",
        target: ref,
        noun: "deployment",
        rows,
        read: (item, position): WorkerDeployment => {
          const versions = rows(item, "versions").map((v) => {
            const id = dig(v, "version_id");
            const known = numbers.get(id);
            return {
              version: opaque("worker-version", id),
              number: optional(integer(1)).read(known?.number),
              percentage: percentage.read(dig(v, "percentage")),
              source: optional(oneOf(...DEPLOYED_FROM)).read(known?.source),
            };
          });
          const strategy = oneOf("percentage").read(dig(item, "strategy"));
          const total = versions.reduce((sum, v) => sum + v.percentage, 0);
          return {
            deployment: opaque("worker-deployment", dig(item, "id")),
            active: position === 0,
            createdAt: instant.read(dig(item, "created_on")),
            source: optional(oneOf(...DEPLOYED_FROM)).read(dig(item, "source")),
            strategy,
            versions,
            traffic:
              strategy === "unknown"
                ? "unknown"
                : Math.abs(total - 100) < 0.01
                  ? "complete"
                  : "inconsistent",
            commit: null,
          };
        },
      },
      asked,
    );
    return { data: { ref, deployments: data }, ...rest };
  },
});

const commit = text(/^[0-9a-f]{40}$/, 40);
const stage = {
  stage: optional({
    ...oneOf("queued", "initialize", "clone_repo", "build", "deploy"),
    path: "latest_stage.name",
  }),
  status: optional({
    ...oneOf("success", "idle", "active", "failure", "canceled", "skipped"),
    path: "latest_stage.status",
  }),
};
const projectFields = {
  createdAt: optional({ ...instant, path: "created_on" }),
  usesFunctions: optional({ ...flag, path: "uses_functions" }),
  production: optional({
    ...shape({
      createdAt: instantOf("created_on"),
      commit: optional({ ...commit, path: "deployment_trigger.metadata.commit_hash" }),
      ...stage,
    }),
    path: "canonical_deployment",
  }),
};
const project = shape({ ref: reference, ...projectFields });
export type PagesProject = ReturnType<typeof project.read>;
function instantOf(path: string) {
  return { ...instant, path };
}

export const listPagesProjects = defineTool<ListInput & { accountAlias: string }, PagesProject[]>({
  name: "list_pages_projects",
  description: "Lists the granted Pages projects of one account.",
  operations: ["pages.projects.list"],
  properties: { accountAlias: ALIAS, ...LIST_PROPERTIES },
  required: ["accountAlias"],
  output: listOf(project),
  run: (session, { accountAlias, ...asked }) =>
    listGranted(
      session,
      {
        operationId: "pages.projects.list",
        target: accountRef(session.context, accountAlias),
        kind: "pages_project",
        scopeAlias: accountAlias,
        rows,
        idPath: "name",
        read: (item, ref) => ({ ref, ...shape(projectFields).read(item) }),
      },
      asked,
    ),
});

const pagesDeploymentFields = {
  createdAt: instantOf("created_on"),
  environment: oneOf("preview", "production"),
  trigger: optional({
    ...oneOf("github:push", "ad_hoc", "deploy_hook"),
    path: "deployment_trigger.type",
  }),
  commit: optional({ ...commit, path: "deployment_trigger.metadata.commit_hash" }),
  /** The deployment was made from files that the commit does not contain. */
  commitDirty: optional({ ...flag, path: "deployment_trigger.metadata.commit_dirty" }),
  ...stage,
};
const pagesDeployment = shape({
  deployment: handle,
  ...pagesDeploymentFields,
  /** `incomplete` when the commit, the stage or its result is missing. */
  evidence: oneOf("complete", "incomplete"),
});
export type PagesDeployment = ReturnType<typeof pagesDeployment.read>;

export const inspectPagesDeployments = defineTool<
  Pick<ListInput, "limit" | "cursor"> & { projectAlias: string },
  { ref: ResourceRef; deployments: PagesDeployment[] }
>({
  name: "inspect_pages_deployments",
  description: "Lists the deployments of one Pages project, without variables or logs.",
  operations: ["pages.deployments.list"],
  properties: {
    projectAlias: ALIAS,
    limit: LIST_PROPERTIES.limit,
    cursor: LIST_PROPERTIES.cursor,
  },
  required: ["projectAlias"],
  output: shape({ ref: reference, deployments: listOf(pagesDeployment) }),
  run: async (session, { projectAlias, ...asked }) => {
    const ref = findGranted(session, "pages_project", projectAlias);
    const { data, ...rest } = await listRows(
      session,
      {
        operationId: "pages.deployments.list",
        target: ref,
        noun: "deployment",
        rows,
        read: (item): PagesDeployment => {
          const fields = shape(pagesDeploymentFields).read(item);
          const whole =
            fields.commit !== null &&
            fields.commitDirty !== true &&
            fields.stage !== null &&
            fields.status !== null;
          return {
            deployment: opaque("pages-deployment", dig(item, "id")),
            ...fields,
            evidence: whole ? "complete" : "incomplete",
          };
        },
      },
      asked,
    );
    return { data: { ref, deployments: data }, ...rest };
  },
});

const buildFields = {
  createdAt: instantOf("created_on"),
  stoppedAt: optional(instantOf("stopped_on")),
  status: oneOf("queued", "initializing", "running", "stopped"),
  outcome: optional({
    ...oneOf("success", "fail", "skipped", "cancelled", "terminated"),
    path: "build_outcome",
  }),
  trigger: optional({
    ...oneOf("push", "pull_request", "manual", "api"),
    path: "build_trigger_metadata.build_trigger_source",
  }),
  commit: optional({ ...commit, path: "build_trigger_metadata.commit_hash" }),
};
const build = shape({ build: handle, ...buildFields });
export type WorkerBuild = ReturnType<typeof build.read>;

/** A build is CI evidence. That it succeeded, or is the newest, does not mean it serves traffic. */
export const listWorkerBuilds = defineTool<
  Pick<ListInput, "limit" | "cursor"> & { workerAlias: string },
  { ref: ResourceRef; builds: WorkerBuild[] }
>({
  name: "list_worker_builds",
  description: "Lists CI builds of one Worker, without logs. Does not say what is deployed.",
  operations: ["workers.builds.list"],
  properties: {
    workerAlias: ALIAS,
    limit: LIST_PROPERTIES.limit,
    cursor: LIST_PROPERTIES.cursor,
  },
  required: ["workerAlias"],
  output: shape({ ref: reference, builds: listOf(build) }),
  run: async (session, { workerAlias, ...asked }) => {
    const ref = findGranted(session, "worker", workerAlias);
    const granted = buildOf(session, ref);
    if (granted === null) {
      throw new ConnectorError("operation_disabled", "the grant has no Builds ID for this Worker");
    }
    const { data, ...rest } = await listRows(
      session,
      {
        operationId: "workers.builds.list",
        target: granted.ref,
        noun: "build",
        rows,
        identity: (item: WorkerBuild) => item.build,
        read: (item): WorkerBuild => {
          const tag = dig(item, "external_script_id");
          if (tag !== undefined && tag !== null && tag !== granted.tag)
            throw new ConnectorError("malformed_response", "the build belongs to another Worker");
          return {
            build: opaque("worker-build", dig(item, "build_uuid")),
            ...shape(buildFields).read(item),
          };
        },
      },
      asked,
    );
    return { data: { ref, builds: data }, ...rest };
  },
});

export const WORKER_TOOLS = [
  listWorkers,
  getWorker,
  getWorkerConfiguration,
  inspectWorkerDeployment,
  listPagesProjects,
  inspectPagesDeployments,
  listWorkerBuilds,
] as const;
