import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  certificateDigest,
  checkPrint,
  decideDisplay,
  decidePilot,
  type Examination,
  type Grant,
  type Master,
  masterDigest,
  permission,
  type PilotEvidence,
  Registry,
  type Route,
  splitRequest,
  verify,
} from "../src/index.ts";

const day = (n: number) => new Date(Date.UTC(2026, 5, n));
const crop = { x: 0, y: 0, width: 3000, height: 3000 };
const master: Master = {
  imageDigest: sha256("master"),
  widthPx: 3000,
  heightPx: 3000,
  iccProfile: { name: "synthetic profile", digest: sha256("profile") },
  crop,
};
const spec = {
  widthIn: 10,
  heightIn: 10,
  minDpi: 300,
  iccProfileDigest: master.iccProfile.digest,
  crop,
};
const id = masterDigest(master);
const grant = (route: Route, change: Partial<Grant> = {}): Grant => ({
  id: "grant-1",
  route,
  masterDigest: id,
  from: day(1).toISOString(),
  until: null,
  revokedAt: null,
  evidence: sha256("permission"),
  ...change,
});
const print = [grant("print")];
const input = { workId: "work-1", masterDigest: id, editionNumber: 1, editionSize: 3 };

describe("print masters", () => {
  it("computes 300 DPI for 3000 pixels over 10 inches, and makes no claim about a sample", () => {
    const result = checkPrint(master, spec);
    assert.deepEqual(result, {
      status: "ready",
      dpi: { x: 300, y: 300 },
      problems: [],
      sample: "not_produced",
    });
    assert.deepEqual(checkPrint(master, { ...spec, widthIn: 10.1, heightIn: 10.1 }).problems, [
      "resolution_too_low",
    ]);
  });
  it("blocks an altered crop, another profile and stretching", () => {
    const altered = { ...crop, x: 1, width: 2999 };
    assert.ok(
      checkPrint(master, { ...spec, crop: altered }).problems.includes("crop_not_approved"),
    );
    assert.deepEqual(checkPrint(master, { ...spec, iccProfileDigest: sha256("other") }).problems, [
      "color_profile_not_approved",
    ]);
    assert.deepEqual(checkPrint(master, { ...spec, heightIn: 8 }).problems, [
      "image_would_be_stretched",
    ]);
    assert.notEqual(masterDigest({ ...master, crop: altered }), id);
    const outside = { ...master, crop: { ...crop, x: 5 } };
    assert.ok(checkPrint(outside, spec).problems.includes("crop_outside_master"));
  });
});

describe("permission", () => {
  it("covers one route, one master and one period", () => {
    assert.equal(permission(print, "print", id, day(2)).allowed, true);
    assert.equal(permission(print, "exhibition", id, day(2)).reason, "no_grant");
    assert.equal(
      permission(print, "print", sha256("x"), day(2)).reason,
      "grant_for_another_master",
    );
    assert.equal(permission(print, "print", id, new Date(0)).reason, "not_started");
    const until = day(3).toISOString();
    assert.equal(permission([grant("print", { until })], "print", id, day(3)).reason, "expired");
    const revoked = [grant("print", { revokedAt: day(2).toISOString() })];
    assert.equal(permission(revoked, "print", id, day(2)).reason, "revoked");
  });
});

describe("certificates", () => {
  it("refuses a duplicate serial, an oversized edition and a missing or revoked grant", () => {
    const registry = new Registry();
    registry.issue(input, print, day(2));
    assert.throws(() => registry.issue(input, print, day(2)), /duplicate/);
    assert.throws(() => registry.issue({ ...input, editionNumber: 4 }, print, day(2)), /above/);
    const more = { ...input, editionNumber: 2, editionSize: 9 };
    assert.throws(() => registry.issue(more, print, day(2)), /size is fixed/);
    const next = { ...input, editionNumber: 2 };
    assert.throws(() => registry.issue(next, [], day(2)), /no_grant/);
    const revoked = [grant("print", { revokedAt: day(2).toISOString() })];
    assert.throws(() => registry.issue(next, revoked, day(3)), /revoked/);
  });

  it("links a reissued certificate and retires the old locator", () => {
    const registry = new Registry();
    const first = registry.issue(input, print, day(2));
    const second = registry.reissue(first.id, "paper_damaged", day(3));
    assert.equal(second.version, 2);
    assert.equal(second.previous, certificateDigest(first));
    assert.notEqual(second.locator, first.locator);
    assert.equal(verify(registry, first.locator, [], []).record, "superseded_locator");
    assert.equal(verify(registry, second.locator, [], []).record, "active");
  });

  it("replaces a work without growing the edition", () => {
    const registry = new Registry();
    const first = registry.issue(input, print, day(2));
    const next = registry.replace(first.id, "lost_in_transit", print, day(3));
    assert.deepEqual([next.editionNumber, next.copy], [1, 2]);
    assert.equal(verify(registry, first.locator, [], []).record, "replaced");
    assert.throws(() => registry.replace(first.id, "again", print, day(4)), /no longer active/);
    assert.throws(() => registry.replace(next.id, "again", [], day(4)), /no_grant/);
    // The refused replacement changed nothing.
    assert.equal(verify(registry, next.locator, [], []).record, "active");
    assert.throws(() => registry.issue(input, print, day(4)), /duplicate/);
  });

  it("cannot be changed through what it returns", () => {
    const registry = new Registry();
    const c = registry.issue(input, print, day(2));
    c.status = "revoked";
    const [stored] = registry.history;
    if (stored) stored.status = "revoked";
    assert.equal(verify(registry, c.locator, [], []).record, "active");
  });
});

describe("authenticity", () => {
  const setup = () => {
    const registry = new Registry();
    const c = registry.issue(input, print, day(2));
    const exam = (change: Partial<Examination> = {}): Examination => ({
      certificateDigest: certificateDigest(c),
      examiner: "examiner-1",
      examinedAt: day(3).toISOString(),
      features: ["paper", "signature"],
      matches: true,
      ...change,
    });
    return { registry, c, exam };
  };

  it("never authenticates an object from a locator alone", () => {
    const { registry, c } = setup();
    // The original and a copy scan to the same text, so both get the same answer.
    const result = verify(registry, c.locator, [], []);
    assert.equal(result.record, "active");
    assert.equal(result.object, "not_established");
    assert.ok(result.reasons.includes("locator_can_be_copied"));
    assert.equal(verify(registry, `loc_${"0".repeat(32)}`, [], []).record, "unknown_locator");
  });

  it("accepts only an independent examination of this certificate version", () => {
    const { registry, c, exam } = setup();
    const object = (e: Examination, interested: string[] = []) =>
      verify(registry, c.locator, [e], interested).object;
    assert.equal(object(exam()), "consistent_with_record");
    assert.equal(object(exam({ matches: false })), "conflicts_with_record");
    assert.equal(object(exam(), ["examiner-1"]), "not_established");
    assert.equal(object(exam({ examinedAt: day(1).toISOString() })), "not_established");
    assert.equal(object(exam({ features: [] })), "not_established");
    assert.equal(object(exam({ certificateDigest: sha256("other") })), "not_established");
    const next = registry.reissue(c.id, "paper_damaged", day(4));
    assert.equal(verify(registry, next.locator, [exam()], []).object, "not_established");
  });

  it("keeps ownership and custody as separate, unanswered questions", () => {
    const { registry, c, exam } = setup();
    const result = verify(registry, c.locator, [exam()], []);
    assert.equal(result.digitalOwnership, "not_assessed");
    assert.equal(result.custody, "not_assessed");
  });
});

describe("privacy", () => {
  it("shows no personal, shipping or serial data in public", () => {
    const row = {
      edition_id: "contract-1:7",
      dongle_serial: "SERIAL-SYNTHETIC",
      print_spec_json: '{"paper":"cotton","size":"10x10"}',
      shipped_to: "1 Synthetic Street",
      status: "pending",
    };
    const registry = new Registry();
    const c = registry.issue(input, print, day(2));
    const split = splitRequest(row, c.id);
    assert.equal(split.fulfilment?.address, row.shipped_to);
    const seen = JSON.stringify([registry.publicView(c.locator), registry.history]);
    for (const secret of [row.shipped_to, row.dongle_serial, row.edition_id]) {
      assert.ok(!seen.includes(secret));
    }
    assert.deepEqual(Object.keys(registry.publicView(c.locator) ?? {}).sort(), [
      "edition",
      "reason",
      "recordedAt",
      "says",
      "status",
      "synthetic",
      "version",
      "workId",
    ]);
    assert.ok(split.missing.includes("print_permission"));
    assert.ok(splitRequest({ ...row, print_spec_json: "{" }, c.id).missing.includes("print_spec"));
  });
});

describe("superseded paper and the last copy", () => {
  it("does not show an old locator as active", () => {
    const registry = new Registry();
    const c = registry.issue(input, print, day(2));
    const next = registry.reissue(c.id, "damaged_paper", day(3));
    assert.equal(registry.publicView(c.locator)?.status, "superseded");
    assert.equal(registry.publicView(next.locator)?.status, "active");
    registry.revoke(c.id, "error", day(4));
    assert.equal(registry.publicView(c.locator)?.status, "revoked");
  });
  it("keeps the active certificate when no further copy can be recorded", () => {
    const registry = new Registry();
    let c = registry.issue(input, print, day(2));
    for (let i = 1; i < 100; i++) c = registry.replace(c.id, "lost", print, day(3));
    assert.equal(c.copy, 100);
    assert.throws(() => registry.replace(c.id, "lost", print, day(3)), /no further copy/);
    assert.equal(registry.publicView(c.locator)?.status, "active");
  });
});

describe("installations", () => {
  const place = {
    masterDigest: id,
    opensAt: day(5).toISOString(),
    closesAt: day(20).toISOString(),
    maxOfflineMs: 2 * 86_400_000,
  };
  const at = (n: number, change: Partial<Grant> = {}) => ({
    grants: [grant("exhibition", change)],
    checkedAt: day(n).toISOString(),
  });
  it("falls back to a notice when offline too long, and says how old its answer is", () => {
    assert.equal(decideDisplay(place, at(6), null, day(6)).reason, "permitted");
    const offline = decideDisplay(place, null, at(6), day(7));
    assert.equal(offline.show, "artwork");
    assert.equal(offline.reason, "permitted_when_last_checked");
    assert.equal(offline.permissionCheckedAt, day(6).toISOString());
    assert.equal(decideDisplay(place, null, at(6), day(9)).reason, "offline_too_long");
    assert.equal(decideDisplay(place, null, null, day(7)).reason, "permission_never_checked");
    assert.equal(decideDisplay(place, null, at(9), day(7)).reason, "clock_not_trusted");
  });
  it("shows no artwork when it cannot read its own times", () => {
    const unknown = { ...at(6), checkedAt: "unknown" };
    assert.equal(decideDisplay(place, null, unknown, day(7)).reason, "clock_not_trusted");
    const forever = { ...place, maxOfflineMs: NaN };
    assert.equal(decideDisplay(forever, null, at(6), day(7)).reason, "offline_too_long");
    assert.throws(() => decideDisplay({ ...place, closesAt: "never" }, at(6), null, day(7)));
  });
  it("stops when the permission or the window ends, online or not", () => {
    const revoked = at(8, { revokedAt: day(8).toISOString() });
    assert.equal(decideDisplay(place, revoked, at(6), day(8)).reason, "permission_revoked");
    const ends = at(6, { until: day(7).toISOString() });
    assert.equal(decideDisplay(place, null, ends, day(7)).reason, "permission_expired");
    assert.equal(decideDisplay(place, at(2), null, day(4)).reason, "outside_exhibition_window");
    assert.equal(decideDisplay(place, at(20), null, day(20)).show, "notice");
  });
});

describe("go, defer or reject", () => {
  const full: PilotEvidence = {
    route: "print",
    masterDigest: id,
    permission: permission(print, "print", id, day(2)),
    artistApproved: true,
    demand: { commitments: 20, needed: 20 },
    economics: { incomePerUnit: 200, costPerUnit: 120 },
    sampleAccepted: true,
    privacyReviewed: true,
  };
  const decide = (change: Partial<PilotEvidence>) => decidePilot({ ...full, ...change });
  it("defers without permission or demand", () => {
    assert.deepEqual(decide({ demand: null }).reasons, ["no_demand_evidence"]);
    assert.equal(decide({ demand: null }).recommendation, "defer");
    assert.equal(decide({ demand: { commitments: 0, needed: 0 } }).recommendation, "defer");
    const none = permission([], "exhibition", id, day(2));
    assert.equal(decide({ route: "exhibition", permission: none }).recommendation, "defer");
    assert.equal(decide({ sampleAccepted: null }).recommendation, "defer");
  });
  it("rejects on a refusal, whatever else is good", () => {
    assert.equal(decide({ artistApproved: false }).recommendation, "reject");
    assert.equal(decide({ privacyReviewed: false }).recommendation, "reject");
    const revoked = [grant("print", { revokedAt: day(2).toISOString() })];
    const withdrawn = permission(revoked, "print", id, day(3));
    assert.equal(decide({ permission: withdrawn }).recommendation, "reject");
    assert.equal(decide({ sampleAccepted: false }).recommendation, "reject");
    const thin = { incomePerUnit: 100, costPerUnit: 100 };
    assert.equal(decide({ economics: thin }).recommendation, "reject");
  });
  it("takes only an explicit yes, for this route and this master", () => {
    const wrongRoute = permission([grant("exhibition")], "exhibition", id, day(2));
    const wrongMaster = { ...full.permission, masterDigest: sha256("another master") };
    for (const p of [wrongRoute, wrongMaster]) {
      assert.deepEqual(decide({ permission: p }).reasons, ["permission_is_for_something_else"]);
    }
    for (const [change, reason] of [
      [{ artistApproved: undefined }, "artist_approval_missing"],
      [{ sampleAccepted: undefined }, "no_physical_sample"],
      [{ privacyReviewed: "yes" }, "privacy_not_reviewed"],
      [{ demand: { commitments: NaN, needed: NaN } }, "demand_too_low"],
      [{ economics: {} }, "economics_unknown"],
      [{ economics: { incomePerUnit: NaN, costPerUnit: 1 } }, "economics_unknown"],
    ] as unknown as [Partial<PilotEvidence>, string][]) {
      const result = decide(change);
      assert.deepEqual([result.recommendation, result.reasons], ["defer", [reason]]);
    }
  });
  it("only ever hands a go to the owner", () => {
    assert.deepEqual(decide({}), {
      route: "print",
      recommendation: "go",
      reasons: [],
      next: "owner_decision",
    });
  });
});
