export const FIXTURES = ["source-symbol", "palette"] as const;
export type Fixture = (typeof FIXTURES)[number];

export interface Profile {
  readonly alias: string;
  readonly model: string;
  readonly artifactDigest: string;
  readonly tokenizerDigest: string;
  readonly expiresAtMs: number;
  readonly requiredBytes: number;
  readonly fixtures: readonly Fixture[];
}

export interface Capability {
  readonly installation: "present" | "missing";
  readonly authorization: "allowed" | "denied";
  readonly qualification: "synthetic" | "unavailable";
  readonly runtime: string | null;
  readonly device: "cpu" | "unified" | "discrete" | null;
  readonly model: string | null;
  readonly artifactDigest: string | null;
  readonly tokenizerDigest: string | null;
  readonly contextTokens: number | null;
  readonly freeBytes: number | null;
  readonly launchIdentity: string | null;
  readonly fixtures: readonly Fixture[];
}

export type Blocker =
  | "profile_missing"
  | "runtime_missing"
  | "unauthorized"
  | "grant_expired"
  | "device_unavailable"
  | "identity_mismatch"
  | "memory_unknown"
  | "memory_insufficient"
  | "fixture_unsupported"
  | "qualification_unavailable"
  | "busy"
  | "cancelled"
  | "worker_failure";

export interface StudioPorts {
  readonly now: () => number;
  readonly inspect: (profile: Profile) => Capability;
  readonly run: (
    launchIdentity: string,
    fixture: Fixture,
    signal: AbortSignal,
  ) => Promise<{ readonly text: string; readonly tokens: number | null }>;
}

function blockers(profile: Profile, capability: Capability, now: number): Blocker[] {
  const reasons: Blocker[] = [];
  if (capability.installation !== "present" || !capability.runtime) reasons.push("runtime_missing");
  if (capability.authorization !== "allowed") reasons.push("unauthorized");
  if (now >= profile.expiresAtMs) reasons.push("grant_expired");
  if (capability.device === null) reasons.push("device_unavailable");
  if (
    capability.model !== profile.model ||
    capability.artifactDigest !== profile.artifactDigest ||
    capability.tokenizerDigest !== profile.tokenizerDigest ||
    capability.launchIdentity === null
  )
    reasons.push("identity_mismatch");
  if (
    capability.freeBytes === null ||
    !Number.isSafeInteger(capability.freeBytes) ||
    capability.freeBytes < 0
  ) {
    reasons.push("memory_unknown");
  } else if (capability.freeBytes < profile.requiredBytes) reasons.push("memory_insufficient");
  if (
    capability.qualification !== "synthetic" ||
    capability.contextTokens === null ||
    !Number.isSafeInteger(capability.contextTokens) ||
    capability.contextTokens <= 0
  ) {
    reasons.push("qualification_unavailable");
  }
  return reasons;
}

/** Fixture-only launcher boundary. A synthetic profile is always selected explicitly. */
export class LocalStudio {
  readonly #profiles: ReadonlyMap<string, Profile>;
  readonly #ports: StudioPorts;
  #active: AbortController | null = null;

  constructor(profiles: readonly Profile[], ports: StudioPorts) {
    this.#profiles = new Map(
      profiles.map((profile) => {
        if (
          !Number.isFinite(profile.expiresAtMs) ||
          !Number.isSafeInteger(profile.requiredBytes) ||
          profile.requiredBytes < 0
        )
          throw new RangeError("invalid studio profile");
        return [profile.alias, { ...profile, fixtures: [...profile.fixtures] }];
      }),
    );
    if (this.#profiles.size !== profiles.length) throw new RangeError("duplicate studio profile");
    this.#ports = ports;
  }

  doctor(alias: string) {
    const profile = this.#profiles.get(alias);
    if (profile === undefined) {
      return { capability: null, blocked: ["profile_missing"] as readonly Blocker[] };
    }
    const observed = this.#ports.inspect(profile);
    const capability = { ...observed, fixtures: [...observed.fixtures] };
    return { capability, blocked: blockers(profile, capability, this.#ports.now()) };
  }

  async run(alias: string, fixture: Fixture) {
    const refuse = (...blocked: Blocker[]) => ({ status: "blocked" as const, blocked });
    const checked = this.doctor(alias);
    if (checked.blocked.length > 0) return refuse(...checked.blocked);
    const profile = this.#profiles.get(alias);
    const capability = checked.capability;
    if (capability === null || profile === undefined || capability.launchIdentity === null) {
      return refuse("identity_mismatch");
    }
    if (!profile.fixtures.includes(fixture) || !capability.fixtures.includes(fixture)) {
      return refuse("fixture_unsupported");
    }
    if (this.#active !== null) return refuse("busy");

    const controller = new AbortController();
    this.#active = controller;
    try {
      const result = await this.#ports.run(capability.launchIdentity, fixture, controller.signal);
      if (controller.signal.aborted) return refuse("cancelled");
      const current = this.doctor(alias);
      if (current.blocked.length > 0) return refuse(...current.blocked);
      if (current.capability?.launchIdentity !== capability.launchIdentity) {
        return refuse("identity_mismatch");
      }
      return { status: "complete" as const, evidenceClass: "synthetic" as const, ...result };
    } catch {
      return refuse(controller.signal.aborted ? "cancelled" : "worker_failure");
    } finally {
      this.#active = null;
    }
  }

  stop(): "cancellation_requested" | "idle" {
    if (this.#active === null) return "idle";
    this.#active.abort();
    return "cancellation_requested";
  }
}
