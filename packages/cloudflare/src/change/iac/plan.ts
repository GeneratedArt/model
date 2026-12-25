import {
  canonicalize,
  isPlainObject,
  structuredDigest,
  type Sha256,
} from "@generatedart/contracts";
import {
  effectiveRisk,
  RISKS,
  type Context,
  type ResourceKind,
  type ResourceRef,
  type Risk,
} from "../../core/contracts/index.ts";
import { isSamePerson } from "../planner/index.ts";
import { checkSettings, readSchema, TERRAFORM_PROVIDER, type ProviderSchema } from "./schema.ts";
import { parseJsonc } from "./parse.ts";
import {
  checkArtifact,
  invalid,
  PROVIDER_ID,
  REVIEW_OPERATIONS,
  ReviewDesk,
  type PlanArtifact,
  type Problem,
  type ReviewBasis,
} from "./review.ts";

export type IacAction = "none" | "read" | "create" | "update" | "delete" | "replace";

export interface IacChange {
  /** Address in the tool's own terms, without provider IDs. */
  readonly address: string;
  readonly kind: ResourceKind | null;
  readonly action: IacAction;
  /** Null for something new, and for something the grant does not know. */
  readonly alias: string | null;
  /** Names of the settings that change. Their values stay out. */
  readonly changed: readonly string[];
  /** Settings that are only known after the tool ran. */
  readonly unknown: readonly string[];
  readonly dependsOn: readonly string[];
  readonly risk: Risk;
}

export interface IacPlanReview {
  readonly schema: "IacPlanReview";
  readonly version: 3;
  readonly tool: PlanArtifact["tool"];
  readonly commit: string;
  readonly artifactDigest: Sha256;
  readonly sourceDigest: Sha256;
  readonly lockDigest: Sha256;
  /** Null if there was none. Settings were then not compared with what the provider knows. */
  readonly providerSchemaDigest: Sha256 | null;
  readonly changes: readonly IacChange[];
  /** Addresses in the order they could be done. Null if they go round in a circle. */
  readonly order: readonly string[] | null;
  /** Addresses that differ from what the tool last saw. */
  readonly drift: readonly string[];
  readonly risk: Risk;
  /** Any of these stops it. */
  readonly problems: readonly Problem[];
  readonly isBlocked: boolean;
  /** Always false. A change is planned again with the connector's own planner. */
  readonly isApplicable: false;
  readonly basis: ReviewBasis;
  readonly evidenceClass: "synthetic";
  readonly digest: Sha256;
}

/** Names of the Terraform resources. Pulumi's follow from them. */
const KINDS: Readonly<Record<string, ResourceKind>> = {
  ...{ account: "account", zone: "zone", workers_script: "worker" },
  ...{ worker_version: "worker_version", workers_deployment: "worker_deployment" },
  ...{ workers_custom_domain: "worker_domain", workers_route: "worker_route" },
  ...{ pages_project: "pages_project", d1_database: "d1_database", r2_bucket: "r2_bucket" },
  ...{ workers_kv_namespace: "kv_namespace", queue: "queue", queue_consumer: "queue_consumer" },
  ...{ workflow: "workflow", dns_record: "dns_record", zone_setting: "zone_setting" },
  ...{ ruleset: "ruleset", zero_trust_access_application: "access_app" },
  zero_trust_access_policy: "access_policy",
};
const camel = (name: string) => name.replace(/_([a-z0-9])/g, (_, one: string) => one.toUpperCase());
const TERRAFORM = new Map(
  Object.entries(KINDS).map(([name, kind]) => [`cloudflare_${name}`, kind]),
);
const PULUMI = new Map(
  Object.entries(KINDS).map(([name, kind]) => {
    const token = camel(name);
    const type = `${token.slice(0, 1).toUpperCase()}${token.slice(1)}`;
    return [`cloudflare:index/${token}:${type}`, kind];
  }),
);
/** The provider ID of these is a name. */
const NAMED: Partial<Record<ResourceKind, string>> = { worker: "script_name" };
/** Settings that lead to another resource, wherever they stand. */
const LEADS_TO: Readonly<Record<string, ResourceKind>> = {
  ...{ namespace_id: "kv_namespace", bucket_name: "r2_bucket", database_id: "d1_database" },
  ...{ script_name: "worker", script: "worker", service: "worker", queue_id: "queue" },
};
/** These name a queue, and only its ID could be checked. */
const BY_NAME = new Set(["queue_name", "dead_letter_queue"]);
/** What a binding of each type must say. Other types cannot be checked. */
const BINDINGS: Readonly<Record<string, readonly string[]>> = {
  ...{ plain_text: [], json: [], secret_text: [], version_metadata: [], queue: [] },
  ...{ kv_namespace: ["namespace_id"], r2_bucket: ["bucket_name"], d1: ["id", "database_id"] },
  ...{ service: ["service"], durable_object_namespace: ["class_name"] },
};
/** Settings in which a resource names itself. */
const OWN_NAMES: Partial<Record<ResourceKind, string>> = { queue: "queue_name" };
/** These can belong to an account or to a zone. */
const IN_EITHER = new Set<ResourceKind>(["ruleset", "access_app", "access_policy"]);
const IN_ZONE = new Set<ResourceKind>(["dns_record", "zone_setting", "worker_route"]);
/** A mistake in one of these is felt by everybody at once. */
const HIGH = new Set<ResourceKind>([
  ...(["account", "zone", "zone_setting", "dns_record", "ruleset"] as const),
  ...(["access_app", "access_policy", "worker_domain", "worker_route"] as const),
]);

type Table = Readonly<Record<string, unknown>>;
const isTable = (value: unknown): value is Table => isPlainObject(value);

/** One entry of either tool, before it is judged. */
interface Entry {
  readonly address: string;
  /** As the provider schema names it. */
  readonly type: string;
  readonly kind: ResourceKind | null;
  readonly action: IacAction;
  readonly before: Table | null;
  readonly after: Table | null;
  readonly unknown: readonly string[];
  readonly dependsOn: readonly string[];
  readonly hidden: boolean;
}

/** Something that changed outside the tool, with both of its sides. */
type Drifted = Pick<Entry, "address" | "type" | "before" | "after">;

const unclean = () => invalid("the export holds state or a secret; clean it and review it again");

/** The key that marks an encrypted value. */
const PULUMI_SECRET = "4dabf18193072939515e22adb298388d";
/** What both tools print for a value they hide. */
const HIDDEN = "[secret]";
const SECRET_KEY = /secret|token|password|passwd|private|credential|api_?key|access_?key/i;
const SECRET_TEXT = /-----BEGIN |\bBearer\s+\S{8}|\bAKIA[0-9A-Z]{16}\b/;

/** Whether a text holds a signed token: `eyJ...`, a dot, more, and another dot. */
const hasToken = (text: string): boolean => {
  // One pattern for all of it would take time that grows with the square of the length.
  const parts = text.split(".");
  return parts.some((part, i) => {
    const middle = parts[i + 1] ?? "";
    if (i + 2 >= parts.length || !/^[\w-]{10,}$/.test(middle)) return false;
    return /\beyJ[\w-]{10}/.test(part.split(/[^\w-]/).at(-1) ?? "");
  });
};

/** Refuses a value that should have been removed before anybody reviewed the export. */
function requireClean(value: unknown, key = ""): void {
  if (typeof value === "string") {
    const isNamed = SECRET_KEY.test(key) && value !== "" && value !== HIDDEN;
    if (isNamed || SECRET_TEXT.test(value) || hasToken(value)) throw unclean();
  } else if (Array.isArray(value)) for (const one of value) requireClean(one, key);
  else if (isTable(value)) {
    const isSecret = value["type"] === "secret_text" || value["type"] === "secret_key";
    const places = Object.hasOwn(value, PULUMI_SECRET)
      ? ["ciphertext", "plaintext", "value"]
      : isSecret
        ? ["text", "keyBase64", "key_base64", "keyJwk", "key_jwk"]
        : [];
    if (places.some((name) => (value[name] ?? HIDDEN) !== HIDDEN)) throw unclean();
    for (const [name, one] of Object.entries(value)) {
      requireClean(one, SECRET_KEY.test(key) ? key : name);
    }
  }
}

/** Whether a tree of marks holds `true` anywhere. */
const isMarked = (marks: unknown): boolean =>
  marks === true ||
  (typeof marks === "object" && marks !== null && Object.values(marks).some(isMarked));

/** A marked value must be gone. */
function requireHidden(value: unknown, marks: unknown): void {
  if (marks === true) {
    if ((value ?? HIDDEN) !== HIDDEN) throw unclean();
  } else if (typeof marks === "object" && marks !== null) {
    const inside = typeof value === "object" && value !== null ? (value as Table) : {};
    for (const [key, mark] of Object.entries(marks)) requireHidden(inside[key], mark);
  }
}

function only(table: Table, allowed: readonly string[]): void {
  // `prior_state`, `variables` and `configuration` end here.
  if (Object.keys(table).some((key) => !allowed.includes(key))) throw unclean();
}

const list = (value: unknown): readonly unknown[] => {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  throw invalid("the export is malformed");
};
const tables = (value: unknown): readonly Table[] =>
  list(value).map((one) => {
    if (isTable(one)) return one;
    throw invalid("the export is malformed");
  });
const strings = (value: unknown): readonly string[] =>
  list(value).map((one) => {
    if (typeof one === "string") return one;
    throw invalid("the export is malformed");
  });
const orNothing = (value: unknown): Table | null => {
  if (value === undefined || value === null) return null;
  if (isTable(value)) return value;
  throw invalid("the export is malformed");
};

const TERRAFORM_ACTIONS: Readonly<Record<string, IacAction>> = {
  ...{ "no-op": "none", read: "read", create: "create", update: "update", delete: "delete" },
  ...{ "delete,create": "replace", "create,delete": "replace" },
};

const typeOf = (one: Table): string =>
  `${one["mode"] === "data" ? "data." : ""}${String(one["type"])}`;

function terraform(root: Table): { entries: Entry[]; drift: Drifted[] } {
  only(root, [
    ...["format_version", "terraform_version", "resource_changes", "resource_drift"],
    ...["complete", "errored", "applyable"],
  ]);
  if (root["complete"] !== true || root["errored"] === true) {
    throw invalid("the export does not say that the plan is complete");
  }
  const isIdle = tables(root["resource_changes"]).every((one) =>
    ["no-op", "read"].includes(strings(orNothing(one["change"])?.["actions"]).join()),
  );
  // With nothing to do, a plan is not applyable either.
  if (root["applyable"] === false && !isIdle) throw invalid("the plan could not be applied");
  if (!/^1\.\d+$/.test(String(root["format_version"]))) {
    throw invalid("this format of the export is not known");
  }
  const entries = tables(root["resource_changes"]).map((one): Entry => {
    only(one, [
      ...["address", "module_address", "mode", "type", "name", "index", "provider_name"],
      ...["change", "action_reason", "previous_address", "depends_on"],
    ]);
    const change = orNothing(one["change"]) ?? {};
    only(change, [
      ...["actions", "before", "after", "after_unknown", "before_sensitive", "after_sensitive"],
      "replace_paths",
    ]);
    const [before, after] = [orNothing(change["before"]), orNothing(change["after"])];
    requireHidden(before, change["before_sensitive"]);
    requireHidden(after, change["after_sensitive"]);
    const action = TERRAFORM_ACTIONS[strings(change["actions"]).join()];
    if (action === undefined) throw invalid("an action is not known");
    if (action === "read" && one["mode"] !== "data") throw invalid("a resource is only read");
    const provider = one["provider_name"];
    const isOurs = provider === TERRAFORM_PROVIDER;
    const pending = orNothing(change["after_unknown"]) ?? {};
    return {
      ...{ address: String(one["address"]), action, before, after },
      type: typeOf(one),
      kind: isOurs ? (TERRAFORM.get(String(one["type"])) ?? null) : null,
      unknown: Object.keys(pending).filter((key) => isMarked(pending[key])),
      dependsOn: strings(one["depends_on"]),
      hidden: isMarked(change["after_sensitive"]),
    };
  });
  const drift = tables(root["resource_drift"]).map((one): Drifted => {
    const change = orNothing(one["change"]) ?? {};
    const [before, after] = [orNothing(change["before"]), orNothing(change["after"])];
    requireHidden(before, change["before_sensitive"]);
    requireHidden(after, change["after_sensitive"]);
    return { address: String(one["address"]), type: typeOf(one), before, after };
  });
  return { entries, drift };
}

const PULUMI_ACTIONS: Readonly<Record<string, IacAction>> = {
  ...{ same: "none", read: "read", refresh: "read", create: "create", update: "update" },
  ...{ delete: "delete", replace: "replace", "create-replacement": "replace" },
  "delete-replaced": "replace",
};
/** What Pulumi writes in place of a value it does not know yet. */
const PULUMI_UNKNOWN = "04da6b54-80e4-46f7-96ec-b56ff0331ba9";

/** The type that a URN names. Those of its parents stand before it, with a `$` between. */
const typeIn = (urn: string): string => {
  const [head = "", project = "", types = "", ...name] = urn.split("::");
  const isWhole = /^urn:pulumi:[^:]+$/.test(head) && /^[^:]+$/.test(project);
  if (!isWhole || !name[0] || /[\r\n\u2028\u2029]/.test(urn)) return "";
  return types.split("$").at(-1) ?? "";
};

/** The summary counts what the tool would do, so it shows whether a step was left out. */
function requireAllSteps(root: Table): void {
  const summary = orNothing(root["changeSummary"]);
  if (summary === null) throw invalid("the export has no summary of its steps");
  const count = new Map<IacAction, number>();
  const add = (op: string, by: number) => {
    const action = PULUMI_ACTIONS[op];
    if (action === undefined) throw invalid("an action is not known");
    count.set(action, (count.get(action) ?? 0) + by);
  };
  for (const [op, times] of Object.entries(summary)) {
    if (!Number.isSafeInteger(times)) throw invalid("the export is malformed");
    add(op, times as number);
  }
  // A replacement has up to three steps, and what stays the same may be left out.
  const replaces = (count.get("replace") ?? 0) > 0;
  const steps = tables(root["steps"]);
  const isReplaced = steps.some(({ op }) => PULUMI_ACTIONS[String(op)] === "replace");
  for (const { op } of steps) add(String(op), -1);
  const isShort = (["create", "update", "delete"] as const).some(
    (one) => (count.get(one) ?? 0) !== 0,
  );
  if (isShort || replaces !== isReplaced) throw invalid("the export does not have every step");
}

function pulumi(root: Table): { entries: Entry[]; drift: Drifted[] } {
  only(root, ["steps", "changeSummary"]);
  requireAllSteps(root);
  const found = new Map<string, Entry>();
  const drift: Drifted[] = [];
  for (const step of tables(root["steps"])) {
    only(step, [
      "op",
      "urn",
      "oldState",
      "newState",
      "detailedDiff",
      "diffReasons",
      "replaceReasons",
    ]);
    const states = [orNothing(step["oldState"]), orNothing(step["newState"])] as const;
    for (const state of states) {
      only(state ?? {}, ["type", "urn", "id", "inputs", "dependencies", "custom", "parent"]);
    }
    const urn = String(step["urn"]);
    const type = typeIn(urn);
    const isOdd = states.some(
      (state) => state !== null && (state["type"] !== type || state["urn"] !== urn),
    );
    if (isOdd || (states[0] ?? states[1]) === null) {
      throw invalid("a step is not about the resource it names");
    }
    const action = PULUMI_ACTIONS[String(step["op"])];
    if (action === undefined) throw invalid("an action is not known");
    // A stack is only a frame for the others, and so is a provider that stays as it is. A new
    // or changed one could work in another account, and is judged as an unsupported type.
    const isSame =
      canonicalize(states[0]?.["inputs"] ?? {}) === canonicalize(states[1]?.["inputs"] ?? {});
    if (type === "pulumi:pulumi:Stack" && action !== "delete" && action !== "replace") continue;
    if (type.startsWith("pulumi:providers:") && action === "none" && isSame) continue;
    const settings = (state: Table | null): Table | null => {
      if (state === null) return null;
      const inputs = orNothing(state["inputs"]) ?? {};
      const names = Object.entries(inputs).map(([key, value]) => [snake(key), value] as const);
      return { ...Object.fromEntries(names), ...("id" in state ? { id: state["id"] } : {}) };
    };
    const [before, after] = [settings(states[0]), settings(states[1])];
    if (step["op"] === "refresh") drift.push({ address: urn, type, before, after });
    const text = JSON.stringify([before, after]);
    const entry: Entry = {
      ...{ address: urn, type, kind: PULUMI.get(type) ?? null, action, before, after },
      unknown: Object.keys(after ?? {}).filter((key) =>
        JSON.stringify(after?.[key] ?? null).includes(PULUMI_UNKNOWN),
      ),
      dependsOn: strings((states[1] ?? states[0])?.["dependencies"]),
      hidden: text.includes(PULUMI_SECRET) || text.includes(HIDDEN),
    };
    // A replacement comes in up to three steps about the same thing.
    const other = found.get(urn);
    if (other !== undefined && (other.action !== "replace" || action !== "replace")) {
      throw invalid("a resource is listed twice");
    }
    found.set(urn, {
      ...entry,
      ...{ before: other?.before ?? before, after: after ?? other?.after ?? null },
      unknown: [...new Set([...(other?.unknown ?? []), ...entry.unknown])],
      dependsOn: [...new Set([...(other?.dependsOn ?? []), ...entry.dependsOn])],
      hidden: entry.hidden || other?.hidden === true,
    });
  }
  return { entries: [...found.values()], drift };
}
const snake = (name: string) => name.replace(/[A-Z]/g, (one) => `_${one.toLowerCase()}`);

/** An address as a review shows it. One that could hold an ID or a sentence is only counted. */
function shown(address: string, position: number): string {
  const [, , type, name] = address.startsWith("urn:pulumi:") ? address.split("::") : [];
  const text = type === undefined || name === undefined ? address : `${type} ${name}`;
  const isPlain = /^[A-Za-z0-9_.:/[\]" -]{1,200}$/.test(text) && text.search(PROVIDER_ID) === -1;
  return isPlain ? text : `(resource ${position + 1})`;
}

/** Dependencies first. Something is deleted before the things it depends on. */
function inOrder(entries: readonly Entry[]): string[] | null {
  const known = new Map(entries.map((entry) => [entry.address, entry]));
  const waits = new Map(entries.map(({ address }) => [address, new Set<string>()]));
  for (const { address, action, dependsOn } of entries) {
    for (const other of dependsOn) {
      if (!known.has(other)) continue;
      const [first, second] = action === "delete" ? [address, other] : [other, address];
      waits.get(second)?.add(first);
    }
  }
  const order: string[] = [];
  while (waits.size > 0) {
    const ready = [...waits].filter(([, others]) => others.size === 0).map(([one]) => one);
    if (ready.length === 0) return null;
    for (const one of ready.toSorted()) {
      order.push(one);
      waits.delete(one);
      for (const others of waits.values()) others.delete(one);
    }
  }
  return order;
}

/** Pulumi writes this into the settings itself. */
const DEFAULTS = "__defaults";

const markOf = (value: unknown): "none" | "hidden" | "pending" | null => {
  if (value === undefined || value === null) return "none";
  if (value === HIDDEN || (isTable(value) && Object.hasOwn(value, PULUMI_SECRET))) return "hidden";
  return value === PULUMI_UNKNOWN ? "pending" : null;
};

/** Reports what does not fit the provider's schema. Says whether a secret would be set. */
function compare(
  schema: ProviderSchema,
  { type, kind, action, before, after, unknown }: Entry,
  report: (what: string) => void,
): boolean {
  const known = schema.get(type);
  if (known === undefined) {
    // A type that is not supported was reported already.
    if (kind !== null) report("the provider schema does not have this type");
    return false;
  }
  // Pulumi's settings were renamed at the top, and its ID is not one of them.
  const isPulumi = type.startsWith("cloudflare:");
  const settings = isPulumi
    ? new Map([
        ["id", { isRequired: false, isSecret: false, inside: null, isMap: false }],
        ...[...known].map(([name, setting]) => [snake(name), setting] as const),
      ])
    : known;
  const options = { mark: markOf, ignore: isPulumi ? [DEFAULTS] : [], unknown, unclean };
  // The former side only matters for a secret that somebody left in it.
  checkSettings(settings, before ?? {}, options);
  if (after === null) return false;
  const { problems, hasSecret } = checkSettings(settings, after, options);
  if (action !== "none" && action !== "read") problems.forEach(report);
  return hasSecret;
}

export class PlanInspector extends ReviewDesk {
  /** What an exported plan would do, in the connector's own terms, and what stops it. */
  inspect(context: Context, planArtifactRef: string): Promise<IacPlanReview> {
    return this.run(context, REVIEW_OPERATIONS.inspect, async () => {
      const { store } = this.ports;
      const artifact = await this.find(planArtifactRef, (ref) => store.plan(ref), checkArtifact);
      return { target: artifact.account, work: (basis) => this.#review(context, artifact, basis) };
    });
  }

  #review(context: Context, artifact: PlanArtifact, basis: ReviewBasis): IacPlanReview {
    const { pinned } = this.ports;
    const { tool, account } = artifact;
    if (account.kind !== "account") throw invalid("a plan belongs to an account");
    if (isSamePerson(artifact.exportedBy, artifact.reviewedBy)) {
      throw invalid("nobody else reviewed the export");
    }
    const root = parseJsonc(this.text(artifact.digest));
    if (!isTable(root)) throw invalid("the export is malformed");
    requireClean(root);
    const { entries, drift } = tool === "terraform" ? terraform(root) : pulumi(root);
    if (new Set(entries.map(({ address }) => address)).size !== entries.length) {
      throw invalid("a resource is listed twice");
    }

    const { providerSchemaDigest } = artifact;
    const schema =
      providerSchemaDigest === null
        ? null
        : readSchema(tool, parseJsonc(this.text(providerSchemaDigest)), artifact.providerVersion);

    if (schema !== null) {
      // Only for a secret in it. That something drifted is a problem in any case.
      const idle = {
        kind: null,
        action: "none",
        unknown: [],
        dependsOn: [],
        hidden: false,
      } as const;
      for (const one of drift) compare(schema, { ...one, ...idle }, () => undefined);
    }

    const names = new Map(entries.map(({ address }, i) => [address, shown(address, i)]));
    const name = (address: string) => names.get(address) ?? "(not in the plan)";
    const problems: Problem[] = [];
    if (artifact.toolVersion !== pinned[tool]) {
      problems.push({ at: "/", what: `it was made with another version of ${tool}` });
    }
    if (artifact.providerVersion !== pinned.providers[tool]) {
      problems.push({ at: "/", what: "it was made with another version of the provider" });
    }
    const changes = entries.map((entry): IacChange => {
      const at = name(entry.address);
      const report = (what: string) => problems.push({ at, what });
      const { kind, action, before, after } = entry;
      const isIdle = action === "none" || action === "read";
      // This is also where a resource that runs a command ends.
      if (kind === null) report("this type of resource is not supported");
      const alias = kind === null ? null : this.#check(context, account, entry, report);
      const isSecret = schema !== null && compare(schema, entry, report);
      if ((entry.hidden || isSecret) && !isIdle)
        report("it sets a secret; rotate it by reference instead");
      for (const other of entry.dependsOn) {
        if (!names.has(other)) report("it depends on something that is not in the plan");
      }
      const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
      const changed = [...keys].filter(
        (key) =>
          canonicalize(before?.[key] ?? null) !== canonicalize(after?.[key] ?? null) &&
          // Pulumi gives the ID of a resource only on its former side.
          !(action === "none" && key === "id" && !Object.hasOwn(after ?? {}, "id")),
      );
      const isFalse = action === "none" && changed.length + entry.unknown.length > 0;
      if (isFalse) report("it is said to stay the same, but its two sides differ");
      if (kind !== null && action !== "delete" && !isIdle)
        this.#references(context, account, entry, report);
      const isLoss = action === "delete" || action === "replace";
      const isWide = kind === null || HIGH.has(kind);
      const risk =
        isIdle && !isFalse
          ? "READ"
          : isLoss
            ? "DESTRUCTIVE"
            : effectiveRisk(isWide ? "HIGH" : "DEV_WRITE", context.environment);
      return {
        ...{ address: at, kind, action, alias, risk },
        changed: isIdle && !isFalse ? [] : plainNames(changed),
        unknown: plainNames(entry.unknown),
        dependsOn: entry.dependsOn.map(name),
      };
    });
    const order = inOrder(entries);
    if (order === null)
      problems.push({ at: "/", what: "the resources depend on each other in a circle" });
    if (drift.length > 0) {
      problems.push({ at: "/", what: `${drift.length} resources changed outside the tool` });
    }
    const review: Omit<IacPlanReview, "digest"> = {
      ...{ schema: "IacPlanReview", version: 3, tool, commit: artifact.commit },
      ...{ artifactDigest: artifact.digest, sourceDigest: artifact.sourceDigest },
      ...{
        lockDigest: artifact.lockDigest,
        providerSchemaDigest,
        changes,
        order: order?.map(name) ?? null,
      },
      drift: drift.map(({ address }, i) => names.get(address) ?? shown(address, i)),
      risk: changes
        .map((change) => change.risk)
        .reduce<Risk>((a, b) => (RISKS.indexOf(a) >= RISKS.indexOf(b) ? a : b), "READ"),
      ...{ problems, isBlocked: problems.length > 0, isApplicable: false, basis },
      evidenceClass: "synthetic",
    };
    return { ...review, digest: structuredDigest("iac-plan-review/v3", review) };
  }

  /** Checks everything that the new settings lead to, bindings above all, against the grant. */
  #references(
    context: Context,
    account: ResourceRef,
    { kind, after }: Entry,
    report: (what: string) => void,
  ): void {
    const problems = new Set<string>();
    const check = (key: string, value: unknown, of: ResourceKind) => {
      const found =
        typeof value === "string"
          ? this.ports.directory.aliasOf(context, of, account.alias, value)
          : null;
      if (found?.environment !== context.environment) {
        problems.add(`its ${key} leads to something that is not granted`);
      }
    };
    const visit = (value: unknown, isTop: boolean): void => {
      if (Array.isArray(value)) for (const one of value) visit(one, false);
      if (!isTable(value)) return;
      for (const [name, one] of Object.entries(value)) {
        const key = snake(name);
        if (one === null) continue;
        if (key === "bindings")
          for (const binding of Array.isArray(one) ? one : [one]) bound(binding);
        // The resource's own name. `#check` has seen to it.
        if (isTop && kind !== null && (key === NAMED[kind] || key === OWN_NAMES[kind])) continue;
        const of = LEADS_TO[key];
        if (of !== undefined) check(key, one, of);
        else if (BY_NAME.has(key))
          problems.add(`its ${key} names a queue, which cannot be checked`);
        else visit(one, false);
      }
    };
    const bound = (value: unknown): void => {
      const binding: Table = isTable(value) ? value : {};
      const type = String(binding["type"]);
      const needs = Object.hasOwn(BINDINGS, type) ? BINDINGS[type] : undefined;
      if (needs === undefined) {
        problems.add("it has a binding of a type that cannot be checked");
        return;
      }
      const has = (name: string) => (binding[name] ?? binding[camel(name)] ?? null) !== null;
      if (needs.length > 0 && !needs.some(has)) {
        problems.add("it has a binding that does not say where it leads");
      }
      if (type === "d1" && has("id")) check("id", binding["id"], "d1_database");
    };
    visit(after, true);
    problems.forEach(report);
  }

  /** Checks account, zone and ID against the grant. Returns the alias of what exists. */
  #check(
    context: Context,
    account: ResourceRef,
    { kind, action, before, after, unknown }: Entry,
    report: (what: string) => void,
  ): string | null {
    const { directory, zones } = this.ports;
    if (kind === null) return null;
    const accountId = directory.resolve(context, account)?.pathIds["account_id"];
    const zoneOfId = (id: unknown) =>
      zones.find(({ ref }) => directory.resolve(context, ref)?.pathIds["zone_id"] === id);
    let scope = account.alias;
    for (const [state, isNew] of [
      [before, false],
      [after, true],
    ] as const) {
      if (state === null) continue;
      const nested = isTable(state["account"]) ? state["account"]["id"] : null;
      const isIn = (key: string) => (state[key] ?? null) !== null || unknown.includes(key);
      const hasAccount =
        isIn("account_id") || (nested ?? null) !== null || unknown.includes("account");
      const isPlaced = IN_ZONE.has(kind)
        ? isIn("zone_id")
        : hasAccount || (IN_EITHER.has(kind) && isIn("zone_id"));
      const isIdle = action === "none" || action === "read";
      if (isNew && !isIdle && kind !== "account" && !isPlaced) {
        report("it does not say which account or zone it is in");
      }
      for (const [key, value] of [
        ["account_id", state["account_id"]],
        ["account", nested],
        ["zone_id", state["zone_id"]],
      ] as const) {
        const id = value ?? null;
        const isPending = key === "account" ? id === null || id === PULUMI_UNKNOWN : true;
        if (isNew && unknown.includes(key) && isPending) report(`its ${key} is not known yet`);
        else if (id === null) continue;
        else if (key !== "zone_id") {
          if (id !== accountId) report("it is in another account");
        } else {
          const zone = zoneOfId(id);
          if (zone === undefined) report("it is in a zone that is not granted");
          else if (IN_ZONE.has(kind)) scope = zone.ref.alias;
        }
      }
    }
    if (action === "create") {
      if (kind === "account") report("it is in another account");
      return null;
    }
    const id = before?.["id"] ?? before?.[NAMED[kind] ?? "id"];
    const alias =
      typeof id === "string" ? directory.aliasOf(context, kind, scope, id)?.alias : undefined;
    if (alias === undefined) report("its ID is not confirmed by the grant");
    return alias ?? null;
  }
}

/** The name of a setting could be anything, so an odd one is only counted. */
const plainNames = (names: readonly string[]): readonly string[] =>
  names.map((name) => (/^[A-Za-z][A-Za-z0-9_-]{0,60}$/.test(name) ? name : "(unnamed)")).toSorted();
