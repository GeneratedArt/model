import { randomBytes } from "node:crypto";
import { ContractError, structuredDigest } from "@generatedart/contracts";
import {
  code,
  digest,
  type Infer,
  int,
  nullable,
  obj,
  oneOf,
  str,
  timestamp,
} from "@generatedart/evaluation-protocol";
import { type Grant, permission } from "./rights.ts";

export const locator = str(/^loc_[0-9a-f]{32}$/, "an opaque locator");

const MAX_COPIES = 100;

const certificate = obj({
  /** Everything here is invented. The field stops a sample from being read as a real certificate. */
  synthetic: oneOf(true),
  id: code,
  version: int(1),
  previous: nullable(digest),
  workId: code,
  masterDigest: digest,
  editionNumber: int(1, 100_000),
  editionSize: int(1, 100_000),
  /** Counts physical objects made for this edition number. A replacement gets the next one. */
  copy: int(1, MAX_COPIES),
  status: oneOf("active", "replaced", "revoked"),
  reason: nullable(code),
  /** Random. It says where to look and carries no serial, owner or place. */
  locator,
  recordedAt: timestamp,
});
export type Certificate = Infer<typeof certificate>;
export const certificateDigest = (c: Certificate) =>
  structuredDigest("synthetic-certificate/v1", certificate.check(c, ""));

/** Kept in another store with its own access. No public function here reads it. */
export interface PrivateFulfilment {
  certificateId: string;
  editionId: string;
  address: string;
  /** The holder's own statement of the chip serial. It is not evidence. */
  claimedSerial: string | null;
}

export interface PublicView {
  synthetic: true;
  workId: string;
  edition: string;
  /** `superseded`: newer paper exists for this object, and this locator is no longer the current one. */
  status: Certificate["status"] | "superseded";
  version: number;
  reason: string | null;
  recordedAt: string;
  says: "The registry has this record. It does not show that the object in front of you is genuine.";
}

const refuse = (message: string, path: string): never => {
  throw new ContractError("semantic_violation", message, path);
};

/** An append-only synthetic registry. It issues nothing real. */
export class Registry {
  readonly #versions: Certificate[] = [];
  #sequence = 0;

  get history(): readonly Certificate[] {
    return structuredClone(this.#versions);
  }

  #latest(id: string): Certificate {
    return this.#versions.findLast((c) => c.id === id) ?? refuse("certificate is unknown", "/id");
  }

  #add(next: Certificate): Certificate {
    this.#versions.push(certificate.check(next, ""));
    return structuredClone(next);
  }

  /** Needs a live print grant for the exact master. */
  issue(
    input: Pick<Certificate, "workId" | "masterDigest" | "editionNumber" | "editionSize">,
    grants: Grant[],
    now: Date,
  ): Certificate {
    const allowed = permission(grants, "print", input.masterDigest, now);
    if (!allowed.allowed) refuse(`print permission: ${allowed.reason}`, "/grants");
    if (input.editionNumber > input.editionSize)
      refuse("number is above the edition size", "/editionNumber");
    for (const c of this.#versions) {
      if (c.workId !== input.workId) continue;
      if (c.editionSize !== input.editionSize) refuse("the edition size is fixed", "/editionSize");
      if (c.editionNumber === input.editionNumber)
        refuse("duplicate edition number", "/editionNumber");
    }
    return this.#create(input, 1, now);
  }

  #create(
    input: Pick<Certificate, "workId" | "masterDigest" | "editionNumber" | "editionSize">,
    copy: number,
    now: Date,
  ): Certificate {
    this.#sequence += 1;
    return this.#add({
      synthetic: true,
      id: `synthetic-${String(this.#sequence).padStart(4, "0")}`,
      version: 1,
      previous: null,
      workId: input.workId,
      masterDigest: input.masterDigest,
      editionNumber: input.editionNumber,
      editionSize: input.editionSize,
      copy,
      status: "active",
      reason: null,
      locator: newLocator(),
      recordedAt: now.toISOString(),
    });
  }

  #supersede(id: string, change: Partial<Certificate>, now: Date): Certificate {
    const last = this.#latest(id);
    if (last.status !== "active") refuse("certificate is no longer active", "/status");
    return this.#add({
      ...last,
      ...change,
      version: last.version + 1,
      previous: certificateDigest(last),
      recordedAt: now.toISOString(),
    });
  }

  /** New paper for the same object. The old locator stops resolving to an active record. */
  reissue(id: string, reason: string, now: Date): Certificate {
    return this.#supersede(id, { locator: newLocator(), reason }, now);
  }

  revoke(id: string, reason: string, now: Date): Certificate {
    return this.#supersede(id, { status: "revoked", reason }, now);
  }

  /** A new object for a lost or damaged one. The edition does not grow. */
  replace(id: string, reason: string, grants: Grant[], now: Date): Certificate {
    const last = this.#latest(id);
    const allowed = permission(grants, "print", last.masterDigest, now);
    if (!allowed.allowed) refuse(`print permission: ${allowed.reason}`, "/grants");
    // Checked first, so a refusal does not leave the edition without an active certificate.
    if (last.copy >= MAX_COPIES) refuse("no further copy can be recorded", "/copy");
    this.#supersede(id, { status: "replaced", reason }, now);
    return this.#create(last, last.copy + 1, now);
  }

  resolve(value: string): { found: Certificate; current: boolean } | null {
    const found = this.#versions.findLast((c) => c.locator === value);
    if (found === undefined) return null;
    return { found: structuredClone(found), current: this.#latest(found.id).locator === value };
  }

  publicView(value: string): PublicView | null {
    const hit = this.resolve(value);
    if (hit === null) return null;
    const c = this.#latest(hit.found.id);
    // Fields are named one by one, so a new private field cannot appear by accident.
    return {
      synthetic: true,
      workId: c.workId,
      edition: `${c.editionNumber} of ${c.editionSize}`,
      status: c.status === "active" && !hit.current ? "superseded" : c.status,
      version: c.version,
      reason: c.reason,
      recordedAt: c.recordedAt,
      says: "The registry has this record. It does not show that the object in front of you is genuine.",
    };
  }
}

export const newLocator = () => `loc_${randomBytes(16).toString("hex")}`;
