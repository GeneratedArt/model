import {
  decodeUtf8,
  isPlainObject,
  sha256,
  structuredDigest,
  type Sha256,
} from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  refKey,
  requireContext,
  RESOURCE_REF_SCHEMA,
  type AliasDirectory,
  type Authorizer,
  type Check,
  type Context,
  type OperationDescriptor,
  type ResourceKind,
  type ResourceRef,
  type Schema,
} from "../../core/contracts/index.ts";
import { closed, FOREIGN, orNull, PLAN_OPERATION, zoneOf } from "../planner/index.ts";
import {
  looksSecret,
  resolveConfig,
  shown,
  type ConfigBinding,
  type Preview,
  type ResolvedConfig,
} from "../workers/index.ts";
import { parseSource, type Value } from "./parse.ts";

// Reviews of declared infrastructure. They read registered files and exports by reference. None
// of them asks the provider, starts a program, or applies anything.

/** A Wrangler configuration at one commit, as the host registered it. */
export interface ConfigSource {
  /** The Worker it configures. */
  readonly worker: ResourceRef;
  readonly path: string;
  readonly digest: Sha256;
  readonly commit: string;
  readonly lockDigest: Sha256;
  readonly wrangler: string;
  /** Which part of the file stands for the environment of `worker`. Null is the top level. */
  readonly section: string | null;
}

/** A plan export that somebody cleaned and somebody else reviewed. */
export interface PlanArtifact {
  readonly tool: "terraform" | "pulumi";
  readonly account: ResourceRef;
  readonly digest: Sha256;
  readonly commit: string;
  readonly sourceDigest: Sha256;
  readonly lockDigest: Sha256;
  readonly toolVersion: string;
  readonly providerVersion: string;
  /** What the provider prints about its settings, for at least the types in the plan. */
  readonly providerSchemaDigest: Sha256 | null;
  readonly exportedBy: string;
  readonly reviewedBy: string;
}

/** What the inventory saw. `inventory` (#82) makes these. */
export interface DeployedBindings {
  readonly worker: ResourceRef;
  readonly observedAt: string;
  /** False if something could not be read. What is missing is then unknown, not absent. */
  readonly isComplete: boolean;
  readonly bindings: readonly BindingReview[];
}

/** Knows only what the host registered. A path, a URL or an unknown name gives null. */
export interface IacStore {
  config(ref: string): Promise<ConfigSource | null>;
  plan(ref: string): Promise<PlanArtifact | null>;
  deployed(ref: string): Promise<DeployedBindings | null>;
  bytes(digest: Sha256): Uint8Array;
}

export interface PinnedVersions {
  readonly wrangler: string;
  readonly terraform: string;
  readonly pulumi: string;
  /** Of the Cloudflare provider of each tool. */
  readonly providers: { readonly terraform: string; readonly pulumi: string };
}

export interface ZoneName {
  readonly ref: ResourceRef;
  /** The domain, for example `example.com`. */
  readonly name: string;
}

export interface ReviewPorts {
  readonly store: IacStore;
  readonly directory: AliasDirectory;
  readonly authorizer: Authorizer;
  readonly zones: readonly ZoneName[];
  readonly pinned: PinnedVersions;
}

export interface Problem {
  /** A path in the file or the address of a resource. */
  readonly at: string;
  readonly what: string;
}

export interface BindingReview {
  readonly name: string;
  readonly type: ConfigBinding["type"];
  /** The alias of what is bound. Null for a binding without a resource of its own. */
  readonly alias: string | null;
}

/** Under what a review was made. Reviews are local: nothing but policy and the grant decide. */
export interface ReviewBasis {
  readonly projectKey: string;
  readonly operationId: string;
  readonly policyRevision: string;
  readonly grantRevision: string;
}

export interface ConfigReview {
  readonly schema: "ConfigReview";
  readonly version: 2;
  readonly worker: ResourceRef;
  readonly commit: string;
  readonly sourceDigest: Sha256;
  readonly lockDigest: Sha256;
  readonly bindings: readonly BindingReview[];
  /** Any of these stops a deployment. */
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
  readonly isValid: boolean;
  readonly basis: ReviewBasis;
  readonly evidenceClass: "synthetic";
  readonly digest: Sha256;
}

export interface InventoryComparison {
  readonly schema: "InventoryComparison";
  readonly version: 2;
  readonly worker: ResourceRef;
  readonly commit: string;
  readonly sourceDigest: Sha256;
  readonly baselineRef: string;
  readonly observedAt: string;
  /** Declared and not deployed. */
  readonly missing: readonly string[];
  /** Declared, but the inventory could not see it, or what it leads to is not known. */
  readonly unknown: readonly string[];
  /** Deployed and not declared. The next deployment removes them. */
  readonly undeclared: readonly string[];
  /** Declared and deployed with another type or resource. */
  readonly different: readonly string[];
  /** Same names, types and resources. The values of variables are not compared. */
  readonly isSame: boolean;
  readonly basis: ReviewBasis;
  readonly evidenceClass: "synthetic";
  readonly digest: Sha256;
}

const digest: Schema = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const word: Schema = { type: "string", minLength: 1, maxLength: 200 };
const commit: Schema = { type: "string", pattern: "^[0-9a-f]{40}$" };
const version: Schema = { type: "string", pattern: "^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}$" };
const checkConfig = compileSchema<ConfigSource>(
  closed({
    ...{ worker: RESOURCE_REF_SCHEMA, digest, commit, lockDigest: digest, wrangler: version },
    path: { type: "string", pattern: "^(?!.*\\.\\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$" },
    section: orNull({ type: "string", pattern: "^[A-Za-z0-9_-]{1,63}$" }),
  }),
);
export const checkArtifact: Check<PlanArtifact> = compileSchema<PlanArtifact>(
  closed({
    ...{ tool: { enum: ["terraform", "pulumi"] }, account: RESOURCE_REF_SCHEMA, digest, commit },
    ...{ sourceDigest: digest, lockDigest: digest, toolVersion: version },
    ...{
      providerVersion: version,
      providerSchemaDigest: orNull(digest),
      exportedBy: word,
      reviewedBy: word,
    },
  }),
);
const checkDeployed = compileSchema<DeployedBindings>(
  closed({
    ...{ worker: RESOURCE_REF_SCHEMA, observedAt: word, isComplete: { type: "boolean" } },
    bindings: {
      ...{ type: "array", maxItems: 1000 },
      items: closed({ name: word, type: word, alias: orNull(word) }),
    },
  }),
);

/** A provider ID, which reviews never repeat. */
export const PROVIDER_ID = /[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

const local = (id: string): OperationDescriptor => ({ ...PLAN_OPERATION, id });
/** Every operation here is local and is decided by policy like any other. */
export const REVIEW_OPERATIONS = {
  validate: local("iac.configuration.validate"),
  inspect: local("iac.plan.inspect"),
  compare: local("iac.inventory.compare"),
  propose: local("iac.source.propose"),
  change: local("iac.configuration.change"),
} as const;

/** Names a review as the reason of a `ChangeIntent`. The plan's digest then depends on it. */
export const reviewRef = ({ digest }: { readonly digest: string }): string =>
  `iac_${digest.slice(7, 39)}`;

export const invalid = (what: string) => new ConnectorError("invalid_request", what);
const denied = (what: string) => new ConnectorError("policy_denied", what);

/** What all reviews share: policy, looking things up by reference, and checking the bytes. */
export class ReviewDesk {
  readonly ports: ReviewPorts;

  constructor(ports: ReviewPorts) {
    this.ports = ports;
  }

  /** Asks policy before and after the work, because a grant can end or change in between. */
  async run<T>(
    context: Context,
    descriptor: OperationDescriptor,
    find: () => Promise<{ readonly target: ResourceRef; readonly work: (basis: ReviewBasis) => T }>,
  ): Promise<T> {
    requireContext(context);
    const ask = async (target: ResourceRef | null) => {
      const answer = await this.ports.authorizer
        .authorize({ context, descriptor, target, approval: null })
        .catch(() => null);
      if (answer === null || (answer.allowed as unknown) !== true) throw denied("policy refused");
      return answer;
    };
    // Whether a reference exists is an answer too, so policy comes first.
    await ask(null);
    const { target, work } = await find();
    if (target.environment !== context.environment) {
      throw denied("the target is in another environment");
    }
    if (this.ports.directory.resolve(context, target) === null) throw denied("not granted");
    const { policyRevision, grantRevision } = await ask(target);
    const { projectKey } = context;
    const result = work({ projectKey, operationId: descriptor.id, policyRevision, grantRevision });
    const last = await ask(target);
    if (last.policyRevision !== policyRevision || last.grantRevision !== grantRevision) {
      throw denied("the grant or policy changed during the review");
    }
    return result;
  }

  async find<T>(ref: string, look: (ref: string) => Promise<T | null>, check: Check<T>) {
    if (typeof ref !== "string" || !/^[a-z]{3}_[A-Za-z0-9_-]{4,64}$/.test(ref)) {
      throw invalid("not a reference; paths and addresses are not accepted");
    }
    const found = await look(ref).catch(() => null);
    // The same answer for unknown and for somebody else's.
    if (found === null) throw denied("not granted");
    return check(structuredClone(found));
  }

  text(wanted: Sha256): string {
    let bytes: Uint8Array;
    try {
      bytes = this.ports.store.bytes(wanted);
    } catch {
      throw new ConnectorError("plan_mismatch", "the file is missing");
    }
    if (sha256(bytes) !== wanted) {
      throw new ConnectorError("plan_mismatch", "the file is not the registered one");
    }
    try {
      return decodeUtf8(bytes);
    } catch {
      throw invalid("the file is not UTF-8 text");
    }
  }
}

const KINDS: Partial<Record<ConfigBinding["type"], ResourceKind>> = {
  ...{ kv_namespace: "kv_namespace", r2_bucket: "r2_bucket", d1: "d1_database", service: "worker" },
};

/** They lead to something, but no alias says to what. */
const UNRESOLVED = new Set<ConfigBinding["type"]>(["queue", "durable_object_namespace"]);

/**
 * Where a file seems to hold a secret, in any of its environments. Names under
 * `secrets.required` are only names.
 */
export function secretsIn(value: Value, at = "", isTelling = false): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((one, i) => secretsIn(one, `${at}/${i}`, isTelling));
  }
  if (typeof value !== "object" || value === null) {
    return looksSecret(isTelling ? "secret" : "", value) ? [at] : [];
  }
  return Object.entries(value).flatMap(([key, one]) => {
    const isList = key === "required" && at.endsWith("/secrets");
    const inside = !isList && (isTelling || looksSecret(key, "x"));
    return secretsIn(one, `${at}/${shown(key)}`, inside);
  });
}

/** Each part is compared with the top level, so their number is bounded, like all lists. */
const MAX_SECTIONS = 50;
const MAX_ROUTES = 1000;
const MAX_PROBLEMS = 200;

/** The first ones. If there are more, that is one of them. */
const bounded = (problems: readonly Problem[]): readonly Problem[] =>
  problems.length <= MAX_PROBLEMS
    ? problems
    : [...problems.slice(0, MAX_PROBLEMS), { at: "/", what: "more is wrong than is listed" }];

/** What Cloudflare takes: a host, with a star only at its start, and a path. */
const ROUTE =
  /^(?:https?:\/\/)?(\*|(?:\*\.?)?[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9])?)(\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?$/i;
const ROUTE_FIELDS = ["pattern", "zone_name", "zone_id", "custom_domain"];
/** Newer versions of Wrangler take these for a custom domain only. */
const DOMAIN_FLAGS = ["enabled", "previews_enabled"];

const sorted = (bindings: readonly BindingReview[]) =>
  bindings.toSorted((a, b) => (a.name < b.name ? -1 : 1));

export class ConfigReviewer extends ReviewDesk {
  /** Whether a configuration can be deployed to this environment, and what it would bind. */
  validate(context: Context, configRef: string): Promise<ConfigReview> {
    return this.run(context, REVIEW_OPERATIONS.validate, async () => {
      const source = await this.source(configRef);
      return {
        target: source.worker,
        work: (basis) => this.review(context, source, this.text(source.digest), basis),
      };
    });
  }

  /** What differs between the file and the deployed Worker. */
  compare(
    context: Context,
    { baselineRef, configRef }: { readonly baselineRef: string; readonly configRef: string },
  ): Promise<InventoryComparison> {
    return this.run(context, REVIEW_OPERATIONS.compare, async () => {
      const source = await this.source(configRef);
      const { store } = this.ports;
      const deployed = await this.find(baselineRef, (ref) => store.deployed(ref), checkDeployed);
      if (refKey(source.worker) !== refKey(deployed.worker))
        throw invalid("the baseline is of another Worker");
      return {
        target: source.worker,
        work: (basis) => {
          const review = this.review(context, source, this.text(source.digest), basis);
          if (!review.isValid) throw invalid("the configuration is not valid; validate it first");
          const there = new Map(deployed.bindings.map((one) => [one.name, one]));
          const here = new Map(review.bindings.map((one) => [one.name, one]));
          const absent = [...here.keys()].filter((name) => !there.has(name));
          const undeclared = [...there.keys()]
            .filter((name) => !here.has(name))
            .map(shown)
            .toSorted();
          const different = [...here.values()]
            .filter(({ name, type, alias }) => {
              const other = there.get(name);
              return other !== undefined && (other.type !== type || other.alias !== alias);
            })
            .map(({ name }) => name);
          const { isComplete, observedAt } = deployed;
          const unresolved = [...here.values()]
            .filter(({ name, type, alias }) => {
              const isUnclear = alias === null || (there.get(name)?.alias ?? null) === null;
              return UNRESOLVED.has(type) && there.get(name)?.type === type && isUnclear;
            })
            .map(({ name }) => name);
          const unknown = [...(isComplete ? [] : absent), ...unresolved].toSorted();
          const changes = absent.length + undeclared.length + different.length;
          const comparison: Omit<InventoryComparison, "digest"> = {
            ...{ schema: "InventoryComparison", version: 2, worker: source.worker, baselineRef },
            ...{ commit: source.commit, sourceDigest: source.digest, observedAt },
            ...{ missing: isComplete ? absent : [], unknown, undeclared },
            different: different.filter((name) => !unresolved.includes(name)),
            isSame: isComplete && changes + unresolved.length === 0,
            basis,
            evidenceClass: "synthetic",
          };
          return { ...comparison, digest: structuredDigest("iac-comparison/v2", comparison) };
        },
      };
    });
  }

  protected source(ref: string): Promise<ConfigSource> {
    return this.find(ref, (one) => this.ports.store.config(one), checkConfig);
  }

  protected review(
    context: Context,
    source: ConfigSource,
    text: string,
    basis: ReviewBasis,
  ): ConfigReview {
    const problems: Problem[] = [];
    const { worker } = source;
    if (worker.kind !== "worker") throw invalid("a configuration belongs to a Worker");
    if (source.wrangler !== this.ports.pinned.wrangler) {
      problems.push({ at: "/", what: "it was made for another version of Wrangler" });
    }
    const value = parseSource(source.path, text);
    const { config, diagnostics } = resolveConfig(value, source.section);
    const pick = (wanted: "error" | "warning") =>
      diagnostics.filter(({ level }) => level === wanted).map(({ at, what }) => ({ at, what }));
    problems.push(...pick("error"));
    const known = new Set(problems.map(({ at }) => at));
    for (const at of new Set(secretsIn(value))) {
      if (!known.has(at)) problems.push({ at, what: "looks like a secret" });
    }
    const others = this.#others(value, source.section);
    problems.push(...others.problems);
    const warnings = [...pick("warning"), ...others.warnings];
    const bindings: BindingReview[] = [];
    if (config !== null) {
      this.#owner(context, worker, config, problems);
      for (const binding of config.bindings) {
        const alias = this.#alias(context, worker, binding);
        bindings.push({ name: binding.name, type: binding.type, alias: alias ?? null });
        if (alias === FOREIGN) {
          problems.push({
            at: `/${shown(binding.name)}`,
            what: "what it binds is not granted in this environment",
          });
        }
        if (binding.type === "queue") {
          warnings.push({
            at: `/${shown(binding.name)}`,
            what: "a queue is bound by name; not resolved",
          });
        }
      }
      for (const preview of config.previews) {
        if (this.#alias(context, worker, preview) === FOREIGN) {
          const what = "what it binds for a preview is not granted in this environment";
          problems.push({ at: `/${shown(preview.name)}`, what });
        }
      }
      problems.push(...this.#routes(context, value, source.section));
    }
    const review: Omit<ConfigReview, "digest"> = {
      ...{ schema: "ConfigReview", version: 2, worker, commit: source.commit },
      ...{ sourceDigest: sha256(text), lockDigest: source.lockDigest },
      ...{ bindings: sorted(bindings), problems: bounded(problems) },
      ...{ warnings, isValid: problems.length === 0, basis, evidenceClass: "synthetic" },
    };
    return { ...review, digest: structuredDigest("iac-config-review/v2", review) };
  }

  /** What is wrong in the rest of the file, and what deletes data. */
  #others(value: Value, section: string | null): { problems: Problem[]; warnings: Problem[] } {
    // What has another form was refused already.
    const top = isPlainObject(value) ? (value as Record<string, Value>) : {};
    const table = isPlainObject(top["env"]) ? top["env"] : {};
    const environments = table as Record<string, Record<string, Value> | null>;
    const sections = [null, ...Object.keys(environments)].filter((name) => name !== section);
    if (sections.length > MAX_SECTIONS) {
      const what = `more than ${MAX_SECTIONS} environments`;
      return { problems: [{ at: "/env", what }], warnings: [] };
    }
    const own = section === null ? top : environments[section];
    const migrations = own?.["migrations"] ?? top["migrations"];
    const isDeleting =
      Array.isArray(migrations) &&
      migrations.some((one) => {
        const deleted = (one as Record<string, Value> | null)?.["deleted_classes"];
        return Array.isArray(deleted) && deleted.length > 0;
      });
    const errors: Problem[] = [];
    for (const name of sections) {
      // Only saves time. The result says the same without it.
      if (errors.length > MAX_PROBLEMS) break;
      for (const { level, at, what } of resolveConfig(value, name).diagnostics) {
        if (level === "error") errors.push({ at, what: `another part of the file: ${what}` });
      }
    }
    // These do not stop a deployment, so neither does their number.
    const more = { at: "/env", what: "other parts of the file have more mistakes than are listed" };
    const warnings = [
      ...errors.slice(0, MAX_PROBLEMS),
      ...(errors.length > MAX_PROBLEMS ? [more] : []),
      ...(isDeleting
        ? [
            {
              at: "/migrations",
              what: "a migration deletes Durable Object classes with their data",
            },
          ]
        : []),
    ];
    return { problems: [], warnings };
  }

  /** The file must configure the Worker it is registered for. */
  #owner(context: Context, worker: ResourceRef, { name }: ResolvedConfig, problems: Problem[]) {
    const id = this.ports.directory.resolve(context, worker)?.pathIds["script_name"];
    if (id !== name) problems.push({ at: "/name", what: "it names another Worker" });
  }

  #alias(context: Context, worker: ResourceRef, binding: ConfigBinding | Preview): string | null {
    const kind = KINDS[binding.type];
    if (kind === undefined || !("provider" in binding)) return null;
    const { directory } = this.ports;
    const found = directory.aliasOf(context, kind, worker.scopeAlias, binding.provider);
    return found?.environment === context.environment ? found.alias : FOREIGN;
  }

  /** Each route must lie in a granted zone, and name that one if it names any. */
  #routes(context: Context, value: Value, section: string | null): Problem[] {
    const { directory, zones } = this.ports;
    const top = value as Record<string, Value>;
    const environments = (top["env"] ?? {}) as Record<string, Record<string, Value>>;
    const own = section === null ? top : (environments[section] ?? {});
    const pick = (key: string) => own[key] ?? top[key];
    const single = pick("route");
    const several = pick("routes") ?? [];
    if (!Array.isArray(several)) return [{ at: "/routes", what: "not a list" }];
    if (several.length > MAX_ROUTES) {
      return [{ at: "/routes", what: `more than ${MAX_ROUTES} entries` }];
    }
    const ids = new Map<ZoneName, string | undefined>();
    const idOf = (zone: ZoneName) => {
      if (!ids.has(zone)) {
        ids.set(zone, directory.resolve(context, zoneOf(zone.ref))?.pathIds["zone_id"]);
      }
      return ids.get(zone);
    };
    const problems: Problem[] = [];
    for (const [i, route] of [...(single === undefined ? [] : [single]), ...several].entries()) {
      const table =
        typeof route === "object" && route !== null && !Array.isArray(route) ? route : {};
      const pattern = typeof route === "string" ? route : table["pattern"];
      const report = (what: string) => problems.push({ at: `/routes/${i}`, what });
      if (typeof pattern !== "string") {
        report("it has no pattern");
        continue;
      }
      const flags = table["custom_domain"] === true ? DOMAIN_FLAGS : [];
      const other = Object.keys(table).find((name) => ![...ROUTE_FIELDS, ...flags].includes(name));
      if (other !== undefined) {
        report(`the setting ${shown(other)} is not supported`);
        continue;
      }
      const [, name = "", path] = ROUTE.exec(pattern) ?? [];
      const host = name.toLowerCase();
      const { custom_domain: isDomain = false } = table;
      // A custom domain is one host and nothing else.
      const isBare = path === undefined && !host.includes("*") && !pattern.includes("://");
      if (host === "" || host.includes("..") || (isDomain !== false && !isBare)) {
        report("its pattern is malformed");
        continue;
      }
      if (typeof isDomain !== "boolean") {
        report("custom_domain is not true or false");
        continue;
      }
      if (flags.some((flag) => flag in table && typeof table[flag] !== "boolean")) {
        report("enabled or previews_enabled is not true or false");
        continue;
      }
      const { zone_name: zoneName, zone_id: zoneId } = table;
      if (host === "*" && zoneName === undefined && zoneId === undefined) {
        report("it matches every host, so it has to name its zone");
        continue;
      }
      // `*example.com` stands for the zone and the hosts in it, and never for another zone.
      const end = host.replace(/^\*/, "");
      const zone =
        host === "*"
          ? zones.find((one) =>
              zoneName === undefined ? idOf(one) === zoneId : one.name === zoneName,
            )
          : zones
              .filter(({ name }) => end === name || end.endsWith(`.${name}`))
              .toSorted((a, b) => b.name.length - a.name.length)[0];
      const id = zone && idOf(zone);
      if (zone === undefined || id === undefined) report("it is in no granted zone");
      else if ((zoneName ?? zone.name) !== zone.name || (zoneId ?? id) !== id) {
        report("it names the wrong zone");
      }
    }
    return problems;
  }
}
