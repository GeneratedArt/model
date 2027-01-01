import assert from "node:assert/strict";
import { test } from "node:test";
import { RIGHTS_PURPOSES, type Purpose } from "../../rights/src/index.ts";
import type { GrantRef } from "../../revocation-replay/src/journal.ts";
import { conformance, contextReceiptDigest, type Input } from "../src/conformance.ts";
import { AT, fixtureAuthority, graph, grant } from "./support.ts";

const SOURCE = "fixture-input-item";
const PARTICIPANT = "fixture-participant-one";
const OTHER = "fixture-participant-two";
const REVISION = `sha256:${"a".repeat(64)}`;
const ref = (subject: string, purpose: Purpose): GrantRef => ({
  subject,
  revision: REVISION,
  purpose,
  scope: "media-input",
  decision: "fixture-reviewed-approval",
});
const request = (action: Purpose, extra: Partial<Input> = {}): Input => ({
  subject: SOURCE,
  revision: REVISION,
  medium: "image",
  processing: "raw",
  attributes: ["generic"],
  participants: [],
  context: "ordinary",
  contextReceipt: null,
  sourceGrant: ref(SOURCE, action),
  participantGrants: [],
  ...extra,
});
const consent = {
  subject: SOURCE,
  expiresAt: "2026-03-02T00:00:00.000Z",
  approvedBy: "context-reviewer",
  verifiedBy: "independent-context-verifier",
  revision: REVISION,
  purposes: ["transform"] as Purpose[],
};

interface Scenario {
  name: string;
  action: Purpose;
  permits: Purpose[];
  input?: Partial<Input>;
  veto?: string;
  expired?: boolean;
  expect: ReturnType<typeof conformance>["reasons"][number] | "allow";
}
const cases: Scenario[] = [
  {
    name: "citation-only catalogue permits a citation",
    action: "cite",
    permits: ["cite"],
    input: { medium: "metadata" },
    expect: "allow",
  },
  {
    name: "citation-only catalogue cannot display item",
    action: "display",
    permits: ["cite"],
    expect: "source_ineligible",
  },
  {
    name: "public metadata does not clear an image study",
    action: "image-study",
    permits: ["cite"],
    expect: "source_ineligible",
  },
  {
    name: "explicit image-study permit",
    action: "image-study",
    permits: ["image-study"],
    expect: "allow",
  },
  {
    name: "display only cannot transform",
    action: "transform",
    permits: ["display"],
    expect: "source_ineligible",
  },
  {
    name: "display only permits display",
    action: "display",
    permits: ["display"],
    expect: "allow",
  },
  {
    name: "storage is distinct from evaluation",
    action: "evaluate",
    permits: ["store"],
    expect: "source_ineligible",
  },
  {
    name: "display does not permit publication",
    action: "publish",
    permits: ["display"],
    expect: "source_ineligible",
  },
  {
    name: "publication does not permit commercial publication",
    action: "commercial-publication",
    permits: ["publish"],
    expect: "source_ineligible",
  },
  {
    name: "commercial permission alone does not permit printing",
    action: "physical-reproduction",
    permits: ["commercial"],
    expect: "source_ineligible",
  },
  {
    name: "transform does not permit sound",
    action: "audio-use",
    permits: ["transform"],
    input: { medium: "sound" },
    expect: "source_ineligible",
  },
  {
    name: "training grant absent",
    action: "training",
    permits: ["evaluate"],
    expect: "source_ineligible",
  },
  {
    name: "expired display license",
    action: "display",
    permits: ["display"],
    expired: true,
    expect: "source_ineligible",
  },
  {
    name: "publication from a withdrawn state",
    action: "publish",
    permits: ["publish"],
    veto: SOURCE,
    expect: "source_ineligible",
  },
  {
    name: "one of two participants vetoes",
    action: "display",
    permits: ["display"],
    input: {
      participants: [PARTICIPANT, OTHER],
      participantGrants: [ref(PARTICIPANT, "display"), ref(OTHER, "display")],
    },
    veto: OTHER,
    expect: "participant_veto",
  },
  {
    name: "bystander grant missing",
    action: "display",
    permits: ["display"],
    input: {
      participants: [PARTICIPANT, OTHER],
      participantGrants: [ref(PARTICIPANT, "display")],
    },
    expect: "participant_veto",
  },
  {
    name: "raw location needs minimization",
    action: "display",
    permits: ["display"],
    input: {
      attributes: ["location"],
      participants: [PARTICIPANT],
      participantGrants: [ref(PARTICIPANT, "display")],
    },
    expect: "sensitive_minimization_required",
  },
  {
    name: "inferred health trace stays sensitive",
    action: "display",
    permits: ["display"],
    input: {
      attributes: ["health"],
      processing: "inferred",
      participants: [PARTICIPANT],
      participantGrants: [ref(PARTICIPANT, "display")],
    },
    expect: "sensitive_minimization_required",
  },
  {
    name: "normalization alone does not supply voice consent",
    action: "audio-use",
    permits: ["audio-use"],
    input: { attributes: ["voice"], processing: "transformed" },
    expect: "sensitive_minimization_required",
  },
  {
    name: "unreviewed sacred pattern",
    action: "transform",
    permits: ["transform"],
    input: { context: "sacred" },
    expect: "context_review_required",
  },
  {
    name: "scoped reviewed pattern",
    action: "transform",
    permits: ["transform"],
    input: { context: "community-specific", contextReceipt: consent },
    expect: "allow",
  },
  {
    name: "same context review cannot be used for publication",
    action: "publish",
    permits: ["publish"],
    input: { context: "community-specific", contextReceipt: consent },
    expect: "context_review_required",
  },
  {
    name: "metadata fallback does not imply publishable media",
    action: "publish",
    permits: ["publish"],
    input: { medium: "metadata" },
    expect: "missing_scope",
  },
  {
    name: "wrong source revision from old backup",
    action: "display",
    permits: ["display"],
    input: { sourceGrant: { ...ref(SOURCE, "display"), revision: "fixture-old-revision" } },
    expect: "source_ineligible",
  },
];

for (const scenario of cases) {
  test(scenario.name, () => {
    const ids = [SOURCE, PARTICIPANT, OTHER];
    const source = grant(SOURCE, scenario.permits);
    if (scenario.expired) source.expiresAt = AT;
    const rights = graph(
      ids.map((id) => ({ id, kind: "artist-source", material: "synthetic", digest: REVISION })),
      [source, grant(PARTICIPANT, [...RIGHTS_PURPOSES]), grant(OTHER, [...RIGHTS_PURPOSES])],
    );
    const result = conformance(
      {
        action: scenario.action,
        at: AT,
        inputs: [request(scenario.action, scenario.input)],
        originalFallback: true,
      },
      rights,
      fixtureAuthority((grant) => grant.subject !== scenario.veto),
      () => AT,
      (digest) => digest === contextReceiptDigest("community-specific", consent),
    );
    if (scenario.expect === "allow") assert.equal(result.outcome, "permitted");
    else {
      assert.equal(result.outcome, "withhold");
      assert.ok(result.reasons.includes(scenario.expect));
      assert.equal(
        result.fallback,
        scenario.action === "training" ? null : "original-generic-primitives",
      );
      const content = JSON.stringify(result);
      for (const id of [...ids, REVISION]) assert.equal(content.includes(id), false);
    }
  });
}

test("missing journal cannot turn a private reference into an empty success", () => {
  const rights = graph(
    [{ id: SOURCE, kind: "artist-source", material: "synthetic", digest: REVISION }],
    [grant(SOURCE, ["display"])],
  );
  const decision = conformance(
    {
      action: "display",
      at: AT,
      inputs: [request("display")],
      originalFallback: false,
    },
    rights,
    () => {
      throw new Error("private marker");
    },
  );
  assert.deepEqual(decision.reasons, ["current_authority_unavailable"]);
  assert.equal(decision.outcome, "withhold");
});

test("authored leak probes catch normalized source markers without echoing their values", async () => {
  const { detectFixtureLeaks, SURFACES } = await import("../src/privacy.ts");
  const marker = "Fixture-Marker-419";
  const pattern = [4, 8, 21, 38, 42, 59];
  const samples = SURFACES.map((surface) => ({
    surface,
    result: ["normalized-values", "time-pattern", "sound-stem"].includes(surface)
      ? pattern.map((point) => point * 0.1 + 12)
      : "output/Ｆｉｘｔｕｒｅ.Marker/419",
  }));
  assert.deepEqual(detectFixtureLeaks(samples, marker, pattern), SURFACES);
  assert.deepEqual(
    detectFixtureLeaks(
      [
        { surface: "filename", result: "original-neutral-geometry.svg" },
        { surface: "time-pattern", result: [1, 5, 6, 9, 20, 45] },
      ],
      marker,
      pattern,
    ),
    [],
  );
});

test("an older scoped grant does not authorize a newer graph revision by subject alone", () => {
  const rights = graph(
    [{ id: SOURCE, kind: "asset", digest: "sha256:" + "ab".repeat(32), material: "synthetic" }],
    [grant(SOURCE, ["display"])],
  );
  const result = conformance(
    {
      action: "display",
      at: AT,
      originalFallback: true,
      inputs: [request("display")],
    },
    rights,
    fixtureAuthority(() => true),
  );
  assert.equal(result.outcome, "withhold");
  assert.deepEqual(result.reasons, ["source_ineligible"]);
});

test("self-supplied context reviews and late revocation cannot authorize output", () => {
  const rights = graph(
    [{ id: SOURCE, kind: "artist-source", material: "synthetic", digest: REVISION }],
    [grant(SOURCE, ["transform"])],
  );
  const input = {
    action: "transform" as const,
    at: AT,
    inputs: [request("transform", { context: "community-specific", contextReceipt: consent })],
    originalFallback: true,
  };
  const authorized = fixtureAuthority(() => true);
  assert.deepEqual(conformance(input, rights, authorized).reasons, ["context_review_required"]);
  const digest = contextReceiptDigest("community-specific", consent);
  let calls = 0;
  const stale = conformance(
    input,
    rights,
    authorized,
    () => AT,
    (received) => {
      calls++;
      return received === digest && calls === 1;
    },
  );
  assert.equal(stale.outcome, "withhold");
  assert.deepEqual(stale.reasons, ["current_authority_unavailable"]);
  const wrongSubject = {
    ...input,
    inputs: [
      request("transform", {
        context: "community-specific",
        contextReceipt: { ...consent, subject: OTHER },
      }),
    ],
  };
  assert.deepEqual(
    conformance(
      wrongSubject,
      rights,
      authorized,
      () => AT,
      () => true,
    ).reasons,
    ["context_review_required"],
  );
});

test("undigested source nodes cannot vouch for a supplied media revision", () => {
  const policy = graph(
    [{ id: SOURCE, kind: "artist-source", material: "synthetic" }],
    [grant(SOURCE, ["evaluate"])],
  );
  assert.equal(
    conformance(
      {
        action: "evaluate",
        at: AT,
        inputs: [request("evaluate")],
        originalFallback: false,
      },
      policy,
      fixtureAuthority(() => true),
    ).outcome,
    "withhold",
  );
});
