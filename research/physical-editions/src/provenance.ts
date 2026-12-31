export interface MasterIdentity {
  readonly release: string;
  readonly variant: string;
  readonly cropDigest: string;
  readonly engine: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface CertificateEvent {
  readonly schema: "physical-certificate/v1";
  readonly serial: string;
  readonly version: number;
  readonly locator: string;
  readonly replaces: string | null;
  readonly title: string | null;
  readonly master: MasterIdentity;
  readonly grantRef: string;
  readonly issuedAt: string;
  readonly state: "issued" | "revoked";
}

export interface Grant {
  readonly ref: string;
  readonly purpose: "print" | "exhibit";
  readonly release: string;
  readonly beginsAt: string;
  readonly endsAt: string;
  readonly revoked: boolean;
}

const opaque = /^[a-zA-Z0-9_-]{1,100}$/u;
const digest = /^[0-9a-f]{64}$/u;
const sameMaster = (a: MasterIdentity, b: MasterIdentity): boolean =>
  a.release === b.release &&
  a.variant === b.variant &&
  a.cropDigest === b.cropDigest &&
  a.engine === b.engine &&
  a.sha256 === b.sha256 &&
  a.bytes === b.bytes;

export function permitted(
  grant: Grant | null,
  purpose: Grant["purpose"],
  release: string,
  at: number,
): boolean {
  return (
    grant !== null &&
    !grant.revoked &&
    grant.purpose === purpose &&
    grant.release === release &&
    Date.parse(grant.beginsAt) <= at &&
    at < Date.parse(grant.endsAt)
  );
}

export class CertificateReview {
  readonly #issued = new Map<string, CertificateEvent>();
  readonly #locators = new Set<string>();

  record(event: CertificateEvent, approvedMaster: MasterIdentity, grant: Grant | null): void {
    const { master, serial, locator, issuedAt, state, replaces } = event;
    const previous = this.#issued.get(serial);
    const at = Date.parse(issuedAt);
    const schema: unknown = event.schema;
    const lifecycle: unknown = state;
    if (
      schema !== "physical-certificate/v1" ||
      !opaque.test(serial) ||
      !opaque.test(locator) ||
      !digest.test(master.sha256) ||
      !digest.test(master.cropDigest) ||
      !Number.isSafeInteger(master.bytes) ||
      master.bytes <= 0 ||
      !Number.isFinite(at) ||
      !sameMaster(master, approvedMaster) ||
      (lifecycle !== "issued" && lifecycle !== "revoked")
    )
      throw new Error("invalid certificate facts");
    if (
      event.version !== (previous?.version ?? 0) + 1 ||
      replaces !== (previous?.locator ?? null) ||
      this.#locators.has(locator) ||
      (previous && at <= Date.parse(previous.issuedAt))
    )
      throw new Error("certificate conflict");
    if (
      state === "issued" &&
      (event.grantRef !== grant?.ref || !permitted(grant, "print", master.release, at))
    )
      throw new Error("print permission missing");
    if (
      state === "revoked" &&
      (previous?.state !== "issued" || !sameMaster(previous.master, master))
    )
      throw new Error("revocation has no matching certificate");
    this.#issued.set(serial, { ...event, master: { ...master } });
    this.#locators.add(locator);
  }

  /** A lookup gives certificate status. A copied locator supplies no physical observation. */
  publicLookup(locator: string) {
    for (const event of this.#issued.values()) {
      if (event.locator !== locator) continue;
      return event.state === "issued"
        ? { status: "issued" as const, serial: event.serial, title: event.title }
        : { status: "revoked" as const };
    }
    return { status: this.#locators.has(locator) ? ("superseded" as const) : ("unknown" as const) };
  }
}

/** Offline display uses the last available grant only until its explicit expiry. */
export function exhibitDecision(grant: Grant | null, release: string, at: number, cached: boolean) {
  return permitted(grant, "exhibit", release, at) && cached ? "synthetic_display" : "defer";
}
