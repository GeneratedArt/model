import {
  digestOf,
  evaluate,
  loadPolicy,
  sha256,
  SHA256,
  type LoadedPolicy,
  type ReceiptLog,
  type TrustedContext,
} from "@generatedart/security-policy";
import { bundleDigest, type AdmissionRegister, type Rights } from "./admission.ts";
import {
  BROWSER_LIMITS,
  PRODUCT_HEADER_RULES,
  missingRequirement,
  runBrowser,
  sweepCgroups,
  type BrowserLimits,
  type BrowserOutcome,
  type BrowserRun,
  type Mode,
} from "./browser.ts";
import { fixtureFiles, type FixtureName } from "./fixtures.ts";

export interface SandboxCapability {
  /** For the built-in fixtures only. */
  fixtures: "AVAILABLE" | "BLOCKED";
  blockedBy: string | null;
  /** For any other bundle. No virtual machine backend exists. */
  artwork: "BLOCKED";
  artworkBlockedBy: "NO_VM_BOUNDARY";
  gpu: "BLOCKED";
  gpuBlockedBy: "NO_ENFORCEABLE_GPU_ISOLATION";
  level: "none" | "container";
  checks: Record<string, boolean>;
  browserVersion: string | null;
  digest: string;
}

export interface PreviewReceipt {
  schema: "generatedart.artwork-preview/v1";
  evidenceClass: "synthetic";
  outcome: BrowserOutcome | "BLOCKED" | "DENIED";
  reason: string | null;
  mode: Mode | null;
  bundleDigest: string | null;
  admissionDigest: string | null;
  capabilityDigest: string;
  browserVersion: string | null;
  limits: BrowserLimits | null;
  events: BrowserRun["events"] | null;
  screenshotDigest: string | null;
  survivors: number;
  clean: boolean;
  wallMs: number;
}

const DENIED_IN_PAGE = [
  "origin",
  "localStorage",
  "cookie",
  "indexedDB",
  "parentDocument",
  "fetchSameOrigin",
  "fetchHost",
  "image",
  "beacon",
  "webSocket",
  "worker",
  "serviceWorker",
  "wasm",
  "eval",
  "inlineScript",
  "childFrame",
  "popup",
  "geolocation",
  "camera",
  "webgl",
  "webgpu",
  "topNavigation",
];

/** These need a parent page. In direct mode they could not fail, so they are left out. */
const EMBED_ONLY = ["parentDocument", "topNavigation", "separateProcess"];

/** Turns one canary run into named checks. A missing answer counts as a failure. */
export function judge(mode: Mode, run: BrowserRun): Record<string, boolean> {
  let page: Record<string, unknown> = {};
  try {
    page = JSON.parse(run.report ?? "{}") as Record<string, unknown>;
  } catch {
    // Every page check below fails.
  }
  return Object.fromEntries(
    [
      ["rendered", run.outcome === "RENDERED"],
      ...DENIED_IN_PAGE.map((name) => [name, page[name] === "denied"] as const),
      ["downloadRefused", run.events.downloads === 0],
      ["popupRefused", run.events.popups === 0],
      ["topPageKept", !run.topNavigated],
      ["workerRefused", run.events.workers === 0],
      ["unprivileged", run.processes.unprivileged],
      ["ownNetwork", run.processes.ownNetwork],
      ["rendererFiltered", run.processes.filtered],
      ["separateProcess", run.separateProcess],
      ["hostFilesHidden", run.processes.hostFilesHidden],
      ["clean", run.clean],
    ]
      .filter(([name]) => mode === "embed" || !EMBED_ONLY.includes(String(name)))
      .map(([name, ok]) => [`${mode}.${String(name)}`, ok === true]),
  );
}

// Probe receipts are descriptive. A serialized result or claimed VM cannot grant launch.
const measured = new WeakSet<SandboxCapability>();

export async function probeSandbox(): Promise<SandboxCapability> {
  const checks: Record<string, boolean> = {};
  let blockedBy = missingRequirement();
  let browserVersion: string | null = null;
  if (blockedBy === null) {
    try {
      sweepCgroups();
      for (const mode of ["embed", "direct"] as const) {
        const run = await runBrowser(fixtureFiles("capabilities"), mode, BROWSER_LIMITS);
        browserVersion = run.browserVersion;
        Object.assign(checks, judge(mode, run));
      }
      blockedBy = Object.entries(checks).find(([, ok]) => !ok)?.[0] ?? null;
    } catch {
      blockedBy = "setup";
    }
  }
  const body = {
    fixtures: blockedBy === null ? ("AVAILABLE" as const) : ("BLOCKED" as const),
    blockedBy,
    artwork: "BLOCKED" as const,
    artworkBlockedBy: "NO_VM_BOUNDARY" as const,
    gpu: "BLOCKED" as const,
    gpuBlockedBy: "NO_ENFORCEABLE_GPU_ISOLATION" as const,
    level: blockedBy === null ? ("container" as const) : ("none" as const),
    checks,
    browserVersion,
  };
  const capability = Object.freeze({
    ...body,
    checks: Object.freeze(checks),
    digest: digestOf(body),
  });
  measured.add(capability);
  return capability;
}

const empty = (capability: SandboxCapability): PreviewReceipt => ({
  schema: "generatedart.artwork-preview/v1",
  evidenceClass: "synthetic",
  outcome: "BLOCKED",
  reason: null,
  mode: null,
  bundleDigest: null,
  admissionDigest: null,
  capabilityDigest: capability.digest,
  browserVersion: null,
  limits: null,
  events: null,
  screenshotDigest: null,
  survivors: 0,
  clean: true,
  wallMs: 0,
});

/** Runs one built-in fixture. There is no parameter for other content. */
export async function runFixture(
  name: FixtureName,
  capability: SandboxCapability,
  opts: {
    mode?: Mode;
    limits?: Partial<BrowserLimits>;
    cancel?: AbortSignal;
    /** `product` answers with the headers observed on the product renderer. */
    headers?: "strict" | "product";
    tokenHash?: string;
  } = {},
): Promise<{ receipt: PreviewReceipt; run: BrowserRun | null }> {
  const files = fixtureFiles(name);
  const receipt = { ...empty(capability), bundleDigest: bundleDigest(files) };
  if (opts.tokenHash !== undefined && !/^0x[0-9a-f]{64}$/.test(opts.tokenHash))
    return { receipt: { ...receipt, outcome: "DENIED", reason: "TOKEN_HASH" }, run: null };
  const limits = { ...BROWSER_LIMITS };
  for (const key of Object.keys(limits) as (keyof BrowserLimits)[]) {
    const wanted = opts.limits?.[key];
    if (wanted === undefined) continue;
    if (!(Number.isSafeInteger(wanted) && wanted > 0 && wanted <= BROWSER_LIMITS[key]))
      return { receipt: { ...receipt, outcome: "DENIED", reason: "LIMIT_RAISED" }, run: null };
    limits[key] = wanted;
  }
  if (!measured.has(capability))
    return { receipt: { ...receipt, reason: "UNVERIFIED_CAPABILITY" }, run: null };
  if (capability.fixtures !== "AVAILABLE")
    return { receipt: { ...receipt, reason: capability.blockedBy }, run: null };
  const mode = opts.mode ?? "embed";
  const run = await runBrowser(
    files,
    mode,
    limits,
    opts.cancel,
    opts.headers === "product" ? PRODUCT_HEADER_RULES : undefined,
    opts.tokenHash,
  );
  return {
    receipt: {
      ...receipt,
      outcome: run.outcome,
      mode,
      browserVersion: run.browserVersion,
      limits,
      events: run.events,
      screenshotDigest: run.screenshot ? sha256(run.screenshot) : null,
      survivors: run.survivors,
      clean: run.clean,
      wallMs: run.wallMs,
    },
    run,
  };
}

/**
 * The entry point for real bundles. It decides and records, and always ends in
 * a refusal, because no virtual machine backend exists to run the bundle.
 */
export function requestArtworkPreview(
  files: ReadonlyMap<string, Buffer>,
  admissionDigest: string,
  capability: SandboxCapability,
  ctx: Omit<TrustedContext, "isolation" | "admissionDigest">,
  host: { register: AdmissionRegister; rights: Rights | null },
  opts: { gpu?: boolean; policy?: LoadedPolicy; log?: ReceiptLog } = {},
): PreviewReceipt {
  const receipt = {
    ...empty(capability),
    bundleDigest: bundleDigest(files),
    admissionDigest: SHA256.test(admissionDigest) ? admissionDigest : null,
  };
  const policy = opts.policy ?? loadPolicy();
  const trusted: TrustedContext = {
    ...ctx,
    isolation: { level: measured.has(capability) ? capability.level : "none", gpu: false },
    // Always set, so that a value in `ctx` can never stand in for the register.
    admissionDigest: host.register.covers(admissionDigest, files, host.rights, ctx.now)
      ? admissionDigest
      : "",
  };
  const request = {
    tool: opts.gpu ? "gpu.render" : "browser.render",
    operation: "render",
    resource: {
      type: opts.gpu ? "gpu-job" : "artwork-job",
      project: ctx.project,
      id: receipt.bundleDigest,
      classification: ctx.resourceClassification ?? "unlabelled",
      digest: admissionDigest,
    },
  };
  const decision = evaluate(policy, request, trusted);
  opts.log?.append(request, trusted, decision);
  return decision.effect === "deny"
    ? { ...receipt, outcome: "DENIED", reason: decision.reason }
    : { ...receipt, reason: "NO_VM_BOUNDARY" };
}
