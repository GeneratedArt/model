import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CertificateEvent,
  CertificateReview,
  exhibitDecision,
  type Grant,
  type MasterIdentity,
} from "../src/provenance.ts";

const master: MasterIdentity = {
  release: "release-a",
  variant: "unframed",
  cropDigest: "a".repeat(64),
  engine: "1.0.0",
  sha256: "b".repeat(64),
  bytes: 42,
};
const from = "2026-01-01T00:00:00.000Z";
const until = "2026-02-01T00:00:00.000Z";
const grant: Grant = {
  ref: "gr-a",
  purpose: "print",
  release: master.release,
  beginsAt: from,
  endsAt: until,
  revoked: false,
};
const initial: CertificateEvent = {
  schema: "physical-certificate/v1",
  serial: "serial-01",
  version: 1,
  locator: "public-a",
  replaces: null,
  title: "Synthetic proof",
  master,
  grantRef: grant.ref,
  issuedAt: from,
  state: "issued",
};

test("a print certificate binds an approved master and keeps superseded locators distinct", () => {
  const review = new CertificateReview();
  assert.throws(() =>
    review.record({ ...initial, master: { ...master, cropDigest: master.sha256 } }, master, grant),
  );
  review.record(initial, master, grant);
  assert.throws(() => review.record(initial, master, grant));
  assert.deepEqual(review.publicLookup(initial.locator), {
    status: "issued",
    serial: initial.serial,
    title: initial.title,
  });
  const revoked: CertificateEvent = {
    ...initial,
    version: 2,
    locator: "public-b",
    replaces: "public-a",
    state: "revoked",
    issuedAt: until,
  };
  review.record(revoked, master, null);
  assert.deepEqual(review.publicLookup("public-a"), { status: "superseded" });
  assert.deepEqual(review.publicLookup("public-b"), { status: "revoked" });
  assert.throws(
    () =>
      review.record(
        {
          ...revoked,
          version: 3,
          locator: "public-c",
          replaces: "public-b",
          state: "issued",
          issuedAt: "2026-02-02T00:00:00.000Z",
        },
        master,
        grant,
      ),
    /permission/u,
  );
});

test("offline exhibition is granted separately and ends at expiry", () => {
  const exhibition = { ...grant, purpose: "exhibit" } as const;
  assert.equal(exhibitDecision(grant, master.release, Date.parse(from), true), "defer");
  assert.equal(exhibitDecision(exhibition, master.release, Date.parse(from), false), "defer");
  assert.equal(
    exhibitDecision(exhibition, master.release, Date.parse(from), true),
    "synthetic_display",
  );
  assert.equal(exhibitDecision(exhibition, master.release, Date.parse(until), true), "defer");
});
