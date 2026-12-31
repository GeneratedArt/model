/**
 * The part of a rights decision this package relies on. `EligibilityDecision` from
 * `governance/rights` (#7) already has these fields, so an adapter only has to map a file ID to a
 * node in the rights graph.
 */
export interface Decision {
  readonly outcome: "eligible" | "denied" | "pending_review";
  readonly policyVersion: string;
  readonly validUntil: string | null;
}

export interface RightsPort {
  decide(request: {
    readonly fileId: string;
    readonly revision: string | null;
    readonly purpose: string;
    readonly at: string;
  }): Decision;
}

/** Only an explicit, current `eligible` permits use. Errors and lapsed answers do not. */
export function permits(
  rights: RightsPort,
  fileId: string,
  purpose: string,
  at: string,
  revision: string | null = null,
): boolean {
  try {
    const d = rights.decide({ fileId, purpose, at, revision });
    return (
      d.outcome === "eligible" &&
      (d.validUntil === null || Date.parse(at) < Date.parse(d.validUntil))
    );
  } catch {
    return false;
  }
}
