import {
  canonicalize,
  decodeUtf8,
  sha256,
  structuredDigest,
  type Sha256,
} from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  ENVIRONMENTS,
  requireContext,
  RESOURCE_REF_SCHEMA,
  type AliasDirectory,
  type Context,
  type ResourceKind,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import { parseJsonc } from "../iac/parse.ts";
import { requireConfig, type ConfigBinding } from "./config.ts";

/** Content-addressed bytes, such as the `DigestStore` of `@generatedart/evidence-store`. */
export interface ArtifactStore {
  get(digest: Sha256): Uint8Array;
  put(bytes: Uint8Array): Sha256;
}

/** A binding by alias. A secret has a name only. */
export type ReleaseBinding =
  | { readonly type: "plain_text"; readonly name: string; readonly text: string }
  | { readonly type: "secret_text"; readonly name: string }
  | {
      readonly type: "kv_namespace" | "r2_bucket" | "d1" | "service";
      readonly name: string;
      readonly of: ResourceRef;
    }
  /** The provider binds queues by name. */
  | { readonly type: "queue"; readonly name: string; readonly queueName: string }
  | {
      readonly type: "durable_object_namespace";
      readonly name: string;
      readonly className: string;
    };

/** Everything one upload consists of, and where it came from. */
export interface WorkerRelease {
  readonly schema: "WorkerRelease";
  readonly version: 1;
  readonly target: ResourceRef;
  readonly environment: Context["environment"];
  readonly source: {
    readonly commit: string;
    readonly configDigest: Sha256;
    readonly lockDigest: Sha256;
    readonly wrangler: string;
    /** Of the exact command and environment of the build. */
    readonly buildDigest: Sha256;
  };
  readonly mainModule: string;
  readonly modules: readonly {
    readonly name: string;
    readonly contentType: string;
    readonly digest: Sha256;
    readonly bytes: number;
  }[];
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly bindings: readonly ReleaseBinding[];
  readonly migrationTag: string | null;
  readonly notApplied: readonly string[];
}

const digest = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } as const;
const text = (maxLength: number) => ({ type: "string", maxLength });
const object = (properties: Record<string, object>) => ({
  ...{ type: "object", additionalProperties: false, properties },
  required: Object.keys(properties),
});
const binding = (type: object, more: Record<string, object>) =>
  object({ type, name: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,99}$" }, ...more });

const checkRelease = compileSchema<WorkerRelease>(
  object({
    ...{ schema: { const: "WorkerRelease" }, version: { const: 1 }, target: RESOURCE_REF_SCHEMA },
    environment: { enum: [...ENVIRONMENTS] },
    source: object({
      commit: { type: "string", pattern: "^[0-9a-f]{40}$" },
      ...{ configDigest: digest, lockDigest: digest, wrangler: text(40), buildDigest: digest },
    }),
    mainModule: text(200),
    modules: {
      ...{ type: "array", minItems: 1, maxItems: 100 },
      items: object({
        ...{ name: text(200), contentType: text(100), digest },
        bytes: { type: "integer", minimum: 0 },
      }),
    },
    compatibilityDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    compatibilityFlags: { type: "array", items: text(80), maxItems: 50 },
    bindings: {
      ...{ type: "array", maxItems: 200 },
      items: {
        oneOf: [
          binding({ const: "plain_text" }, { text: text(5120) }),
          binding({ const: "secret_text" }, {}),
          binding(
            { enum: ["kv_namespace", "r2_bucket", "d1", "service"] },
            { of: RESOURCE_REF_SCHEMA },
          ),
          binding({ const: "queue" }, { queueName: text(63) }),
          binding({ const: "durable_object_namespace" }, { className: text(100) }),
        ],
      },
    },
    migrationTag: { type: ["string", "null"], maxLength: 100 },
    notApplied: { type: "array", items: text(40), maxItems: 20 },
  }),
);

const refuse = (reason: string) => new ConnectorError("invalid_request", reason);

/** The tag that identifies the uploaded version of a release at the provider. */
export const releaseTag = (ref: Sha256): string => `ga-${ref.slice(7, 23)}`;

/** Reads a release and checks every byte it consists of. */
export function loadRelease(store: Pick<ArtifactStore, "get">, ref: Sha256): WorkerRelease {
  const read = (one: Sha256): Uint8Array => {
    let bytes: Uint8Array;
    try {
      bytes = store.get(one);
    } catch {
      throw new ConnectorError("plan_mismatch", "an artifact is missing");
    }
    if (sha256(bytes) !== one) {
      throw new ConnectorError("plan_mismatch", "an artifact has other bytes than its digest says");
    }
    return bytes;
  };
  const release = checkRelease(JSON.parse(decodeUtf8(read(ref))));
  if (new Set(release.modules.map(({ name }) => name)).size !== release.modules.length)
    throw refuse("the release repeats a module name");
  for (const module of release.modules) {
    if (read(module.digest).byteLength !== module.bytes) {
      throw new ConnectorError("plan_mismatch", "a module has another size");
    }
  }
  if (!release.modules.some(({ name }) => name === release.mainModule)) {
    throw refuse("the main module is not part of the release");
  }
  return release;
}

/** One command in a disposable directory that holds the pinned source. */
export interface BuildCommand {
  readonly argv: readonly string[];
  /** The complete environment. Nothing is inherited from the host. */
  readonly env: Readonly<Record<string, string>>;
  readonly commit: string;
}
export interface BuildResult {
  readonly exitCode: number;
  /** What the build wrote below its output directory. */
  readonly files: readonly { readonly name: string; readonly bytes: Uint8Array }[];
}
/** Runs a build without credentials and without network. This package includes only fixtures. */
export interface BuildRunner {
  run(command: BuildCommand): Promise<BuildResult>;
}

/**
 * The only command there is. `--dry-run` builds and sends nothing. Credentials could not be
 * used even if the host had some, because the environment is exactly this.
 */
export function buildCommand(commit: string, env: string | null): BuildCommand {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw refuse("a build needs a full commit");
  if (env !== null && !/^[a-z][a-z0-9-]{0,40}$/.test(env)) throw refuse("unsafe environment name");
  return {
    argv: [
      ...["wrangler", "deploy", "--dry-run", "--outdir", "dist", "--config", "wrangler.json"],
      ...["--env", env ?? ""],
    ],
    env: { CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
    commit,
  };
}

const TYPES: Readonly<Record<string, string>> = {
  js: "application/javascript+module",
  mjs: "application/javascript+module",
  wasm: "application/wasm",
  txt: "text/plain",
  html: "text/plain",
  bin: "application/octet-stream",
};
const MAX_BYTES = 10 * 1024 * 1024;

export interface ReleaseInput {
  readonly scopeAlias: string;
  /** The text of `wrangler.json`, exactly as it is at the commit. Its digest is computed here. */
  readonly configText: string;
  /** The text of `pnpm-lock.yaml`. */
  readonly lock: string;
  readonly commit: string;
  readonly wranglerEnv: string | null;
}

/** The one Wrangler version of a lockfile. */
export function lockedWrangler(lock: string): string {
  const found = [...lock.matchAll(/^ {2}'?wrangler@(\d+\.\d+\.\d+)[^\s]*:/gm)].map((m) => m[1]);
  const [version, ...others] = new Set(found);
  if (version === undefined || others.length > 0) {
    throw refuse("the lockfile does not pin exactly one Wrangler");
  }
  return version;
}

/** Bindings that lead to a resource with an alias. */
export const KIND_OF = {
  kv_namespace: "kv_namespace",
  r2_bucket: "r2_bucket",
  d1: "d1_database",
  service: "worker",
} as const satisfies Record<string, ResourceKind>;

/** Builds one environment of a pinned commit and stores the result. Returns its reference. */
export async function buildRelease(
  context: Context,
  input: ReleaseInput,
  ports: {
    readonly runner: BuildRunner;
    readonly store: ArtifactStore;
    readonly directory: AliasDirectory;
  },
): Promise<{ readonly releaseRef: Sha256; readonly release: WorkerRelease }> {
  requireContext(context);
  const { scopeAlias, commit, wranglerEnv, configText, lock } = input;
  const config = requireConfig(parseJsonc(configText), wranglerEnv);
  const wrangler = lockedWrangler(lock);
  const command = buildCommand(commit, wranglerEnv);
  const granted = (kind: ResourceKind, provider: string): ResourceRef => {
    const ref = ports.directory.aliasOf(context, kind, scopeAlias, provider);
    // Mostly an ID of another environment that was copied into this one.
    if (ref === null) throw new ConnectorError("policy_denied", `a ${kind} is not granted here`);
    return ref;
  };
  const target = granted("worker", config.name);
  const bindings = config.bindings.map((one): ReleaseBinding => aliased(one, granted));

  const { exitCode, files } = await ports.runner.run(command);
  if (exitCode !== 0) throw refuse("the build failed");
  const kept = files.filter(({ name }) => !name.endsWith(".map") && name !== "README.md");
  if (new Set(kept.map(({ name }) => name)).size !== kept.length)
    throw refuse("the build repeats a module name");
  if (kept.length > 100 || kept.reduce((sum, { bytes }) => sum + bytes.byteLength, 0) > MAX_BYTES) {
    throw refuse("the build is too large");
  }
  const modules = kept
    .map(({ name, bytes }) => {
      const contentType = TYPES[name.split(".").at(-1) ?? ""];
      if (contentType === undefined || !/^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(name)) {
        throw refuse("the build wrote a file of an unknown kind");
      }
      return { name, contentType, digest: ports.store.put(bytes), bytes: bytes.byteLength };
    })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1));
  const mainModule = (config.main.split("/").at(-1) ?? "").replace(/\.ts$/, ".js");
  if (!modules.some(({ name }) => name === mainModule)) {
    throw refuse("the build did not write the main module");
  }

  const release = checkRelease({
    ...{ schema: "WorkerRelease", version: 1, target, environment: context.environment },
    source: {
      ...{
        commit,
        configDigest: sha256(configText),
        lockDigest: sha256(lock),
        wrangler,
      },
      buildDigest: structuredDigest("worker-build/v1", command),
    },
    ...{ mainModule, modules, bindings },
    compatibilityDate: config.compatibilityDate,
    compatibilityFlags: config.compatibilityFlags,
    migrationTag: config.migrationTag,
    notApplied: config.notApplied,
  });
  return { releaseRef: ports.store.put(Buffer.from(canonicalize(release))), release };
}

function aliased(
  one: ConfigBinding,
  granted: (kind: ResourceKind, provider: string) => ResourceRef,
): ReleaseBinding {
  if (one.type === "queue") return { type: "queue", name: one.name, queueName: one.provider };
  if (!("provider" in one)) return one;
  return { type: one.type, name: one.name, of: granted(KIND_OF[one.type], one.provider) };
}
