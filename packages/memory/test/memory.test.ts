import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  sealRecord,
  sha256,
  structuredDigest,
  type Claim,
  type Decision,
  type Receipt,
  type SourceRef,
} from "@generatedart/contracts";
import {
  Memory,
  LEARNING_MEDIA_TYPE,
  learningBytes,
  searchLearning,
  submitLearning,
  type LearningMetadata,
  repairProblems,
  statementProblems,
  type Snapshot,
  type MemoryOptions,
  type Repair,
  type Submission,
} from "@generatedart/memory";

const BROKEN = "a".repeat(40);
const FIXED = "b".repeat(40);
const project = "synthetic";
const at = (minute: number): string =>
  new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
const NOW = at(500);
const use = { purpose: "engineering", at: NOW };

const base = (createdAt: string, producer: string) => ({
  schemaVersion: 1 as const,
  project,
  classification: "public" as const,
  policyVersion: "policy-0",
  createdAt,
  provenance: {
    producer,
    method: "deterministic" as const,
    evidenceClass: "synthetic" as const,
    derivedFrom: [],
  },
});
const subject = (revision: string, repositoryId = 1) => ({
  repositoryId,
  repository: "synthetic/example",
  revision,
});

function source(name: string, body = `source ${name}`): SourceRef {
  return sealRecord<"SourceRef">({
    schema: "SourceRef",
    id: `src_t-${name}`,
    ...base(at(0), "indexer"),
    origin: {
      kind: "git",
      subject: subject(FIXED),
      locator: { path: `src/${name}.ts`, blobSha: "c".repeat(40), startLine: 1, endLine: 2 },
    },
    content: { digest: sha256(body), byteLength: body.length, mediaType: "text/plain" },
  });
}

function claim(name: string, statement: string, sources: SourceRef[], extra: Partial<Claim> = {}) {
  return sealRecord<"Claim">({
    schema: "Claim",
    id: `clm_t-${name}`,
    ...base(at(10), "author"),
    subject: subject(FIXED),
    statement,
    kind: "fact",
    basis: "implemented",
    status: "received",
    confidence: "high",
    evidence: sources.map((s) => ({ sourceId: s.id, sourceDigest: s.digest })),
    supersedes: [],
    expiresAt: null,
    ...extra,
  });
}

function run(
  name: string,
  actor: string,
  revision: string,
  minute: number,
  check: "pass" | "fail" | "skip",
  patch = false,
): Receipt {
  const outcome = check === "fail" ? "fail" : "pass";
  return sealRecord<"Receipt">({
    schema: "Receipt",
    id: `rcp_t-${name}`,
    ...base(at(minute + 2), actor),
    subject: subject(revision),
    task: null,
    actor: { id: actor, role: patch ? "writer" : "runner" },
    action: patch ? "propose_patch" : "run_checks",
    outcome,
    reasonCode: outcome === "pass" ? null : "check_failed",
    attempt: 1,
    leaseEpoch: null,
    startedAt: at(minute),
    finishedAt: at(minute + 1),
    patchDigest: patch ? sha256(name) : null,
    checks: [
      { id: "capture-preview", required: check !== "skip", outcome: check },
      { id: "lint", required: true, outcome: "pass" },
    ],
    artifacts: [],
  });
}

const repair = (extra: Partial<Repair> = {}): Repair => ({
  check: "capture-preview",
  failure: run("fail", "ci", BROKEN, 1, "fail"),
  repair: run("patch", "fixer", FIXED, 3, "pass", true),
  rerun: run("rerun", "other-runner", FIXED, 6, "pass"),
  others: [],
  ...extra,
});

function decision(
  target: Claim | SourceRef | Receipt | Decision,
  evidence: { id: string; digest: string }[],
  extra: Partial<Decision> = {},
): Decision {
  return sealRecord<"Decision">({
    schema: "Decision",
    id: `dec_${target.digest.slice(7, 20)}`,
    ...base(at(100), "librarian"),
    subject: null,
    kind: "admission",
    verdict: "approve",
    target: { digest: target.digest, authoredBy: target.provenance.producer },
    decidedBy: { id: "librarian", role: "verifier" },
    reasons: ["evidence_checked", "test_definition_checked"],
    evidence: evidence.map(({ id, digest }) => ({ id, digest })),
    expiresAt: null,
    ...extra,
  });
}
const withdraw = (target: Claim | SourceRef | Receipt | Decision): Decision =>
  decision(target, [], { kind: "revocation", verdict: "revoke", reasons: ["rights_withdrawn"] });

const options = (extra: Partial<MemoryOptions> = {}): MemoryOptions => ({
  project,
  admitters: new Set(["librarian", "author", "fixer", "other-runner"]),
  grants: { permits: ({ purpose }) => purpose === "engineering" },
  ...extra,
});

/** Submits, approves and publishes one claim per name. */
function filled(names: string[], extra: Partial<MemoryOptions> = {}, location = ":memory:") {
  const memory = new Memory(location, options(extra));
  const sources = names.map((n) => source(n));
  const claims = names.map((n, i) =>
    claim(n, `Lesson about ${n} capture`, sources.slice(i, i + 1)),
  );
  claims.forEach((c, i) => {
    admit(memory, c, sources.slice(i, i + 1));
  });
  memory.publish(at(200));
  return { memory, sources, claims };
}
function admit(memory: Memory, c: Claim, sources: SourceRef[], extra: Partial<Submission> = {}) {
  const got = memory.submit(
    { claim: c, topic: c.id, sources, repair: null, participants: [], ...extra },
    at(20),
  );
  assert.equal(got.state, "pending", got.reasons.join());
  const evidence = [...sources, ...(extra.repair ? [extra.repair.rerun] : [])];
  const d = memory.decide(decision(c, evidence), at(110));
  assert.equal(d.state, "approved", d.reasons.join());
}
const ids = (memory: Memory, query = "capture", u = use): string[] =>
  memory
    .search(query, u)
    .map((l) => l.claim.id.replace("t-", ""))
    .sort();

const sealRecordAgain = (s: SourceRef, minute: number): SourceRef => {
  const body = { ...s };
  Reflect.deleteProperty(body, "digest");
  return sealRecord<"SourceRef">({ ...body, createdAt: at(minute) });
};

it("keeps typed lessons pending until the exact independent approval is authenticated", () => {
  const metadata: LearningMetadata = {
    schema: "generatedart.learning/v1",
    category: "artist-approved-revision",
    purpose: "engineering",
    modelRevision: sha256("fixture model configuration"),
    runtimeRevision: sha256("fixture runtime"),
  };
  const bytes = learningBytes(metadata);
  const { digest: _, ...draft } = source("learning");
  const manifest = sealRecord<"SourceRef">({
    ...draft,
    content: {
      digest: sha256(bytes),
      byteLength: bytes.byteLength,
      mediaType: LEARNING_MEDIA_TYPE,
    },
  });
  const artwork = source("approved-revision");
  const sources = [manifest, artwork];
  const lesson = claim(
    "revision",
    "Keep the capture palette from the approved composition.",
    sources,
    {
      expiresAt: at(900),
    },
  );
  const trusted = new Set(sources.map(({ digest }) => digest));
  const config = options({ authority: ({ digest }) => trusted.has(digest) });
  const memory = new Memory(":memory:", config);
  try {
    const submission = {
      claim: lesson,
      topic: "artwork.revision",
      sources,
      repair: null,
      participants: [],
    };
    const search = (body = bytes) => searchLearning(memory, "capture", use, () => body);
    assert.throws(
      () =>
        submitLearning(memory, submission, { ...metadata, category: "recovery-procedure" }, at(20)),
      /pinned/,
    );
    assert.equal(submitLearning(memory, submission, metadata, at(20)).state, "pending");
    const approve = decision(lesson, sources);
    assert.equal(memory.decide(approve, at(110)).applied, false);
    const self = decision(lesson, sources, {
      target: { digest: lesson.digest, authoredBy: "fixer" },
      decidedBy: { id: "author", role: "verifier" },
    });
    trusted.add(self.digest);
    assert.equal(memory.decide(self, at(110)).applied, false);
    const partial = decision(lesson, [artwork]);
    trusted.add(partial.digest);
    assert.equal(memory.decide(partial, at(110)).applied, false);
    assert.deepEqual(search(), []);
    trusted.add(approve.digest);
    assert.equal(memory.decide(approve, at(110)).applied, true);
    memory.publish(at(200));
    assert.deepEqual(
      search().map(({ metadata }) => metadata),
      [metadata],
    );
    assert.deepEqual(search(new Uint8Array(bytes.byteLength)), []);
    assert.deepEqual(
      searchLearning(memory, "capture", { ...use, purpose: "training" }, () => bytes),
      [],
    );
    const cache = {
      kind: "answer",
      key: "revision",
      value: "approved",
      dependsOn: [lesson.digest],
    } as const;
    memory.derive(cache, use);
    assert.equal(memory.derived("answer", cache.key, use), "approved");
    const backup = memory.snapshot();
    assert.throws(() => Memory.restore(":memory:", options(), backup, [], NOW), /authority mode/);
    assert.throws(() => Memory.restore(":memory:", config, backup, [], NOW), /withdrawal witness/);
    trusted.delete(approve.digest);
    assert.deepEqual(search(), []);
    assert.equal(memory.derived("answer", cache.key, use), null);
    const revoked = withdraw(artwork);
    trusted.add(revoked.digest);
    assert.equal(memory.decide(revoked, at(600)).applied, true);
    trusted.add(approve.digest);
    const restored = Memory.restoreTrusted(
      ":memory:",
      config,
      backup,
      memory.revocations(),
      at(601),
      () => true,
    );
    try {
      restored.observeSource(manifest.id, manifest.digest, at(602));
      assert.deepEqual(
        searchLearning(restored, "capture", { ...use, at: at(603) }, () => bytes),
        [],
      );
      assert.equal(restored.derived("answer", cache.key, use), null);
    } finally {
      restored.close();
    }
  } finally {
    memory.close();
  }
});

it("requires a matching patched revision and patch digest for a verified fix", () => {
  const metadata: LearningMetadata = {
    schema: "generatedart.learning/v1",
    category: "verified-fix",
    purpose: "engineering",
    modelRevision: null,
    runtimeRevision: sha256("repair fixture runtime"),
  };
  const bytes = learningBytes(metadata);
  const { digest: _, ...draft } = source("repair-metadata");
  const context = sealRecord<"SourceRef">({
    ...draft,
    content: {
      digest: sha256(bytes),
      byteLength: bytes.byteLength,
      mediaType: LEARNING_MEDIA_TYPE,
    },
  });
  const sources = [context, source("repair-observation")];
  const observed = repair();
  const { digest: _rerun, ...rerun } = observed.rerun;
  const pinned = sealRecord<"Receipt">({ ...rerun, patchDigest: observed.repair.patchDigest });
  const c = claim("repair-v1", "The capture fixture needs its checked repair.", sources, {
    expiresAt: at(900),
  });
  const trusted = new Set(
    [...sources, observed.failure, observed.repair, pinned].map(({ digest }) => digest),
  );
  const memory = new Memory(
    ":memory:",
    options({ authority: ({ digest }) => trusted.has(digest) }),
  );
  try {
    const submission = {
      claim: c,
      topic: "capture.repair",
      sources,
      participants: [],
      repair: observed,
    };
    assert.throws(() => submitLearning(memory, submission, metadata, at(20)), /exact patch/);
    assert.equal(
      submitLearning(
        memory,
        {
          ...submission,
          repair: { ...observed, rerun: pinned },
        },
        metadata,
        at(20),
      ).state,
      "pending",
    );
    const approval = decision(c, [...sources, pinned]);
    trusted.add(approval.digest);
    assert.equal(memory.decide(approval, at(110)).applied, true);
    memory.publish(at(200));
    assert.equal(searchLearning(memory, "capture", use, () => bytes)[0]?.rerun, true);
    trusted.delete(pinned.digest);
    assert.deepEqual(
      searchLearning(memory, "capture", use, () => bytes),
      [],
    );
  } finally {
    memory.close();
  }
});

describe("failure, repair and rerun", () => {
  it("joins the three into an approved lesson that can be traced back", () => {
    const memory = new Memory(":memory:", options());
    const s = source("capture");
    const c = claim("cid", "A preview job needs a cid before capture.", [s]);
    const r = repair();
    admit(memory, c, [s], { repair: r });
    memory.publish(at(200));
    assert.deepEqual(ids(memory), ["clm_cid"]);
    const { nodes, edges } = memory.trace(c.digest);
    assert.deepEqual(
      new Set(edges.map((e) => e.kind)),
      new Set([
        "evidence",
        "verified_by",
        "reruns",
        "repairs",
        "fixed_by",
        "failed_in",
        "decided_by",
      ]),
    );
    assert.ok(nodes.some((n) => n.digest === r.failure.digest));
    const back = memory.trace(r.failure.digest, "dependents");
    assert.ok(back.nodes.some((n) => n.digest === c.digest));
  });

  it("recognises false fixes", () => {
    const cases: [string, Partial<Repair>][] = [
      ["check_did_not_pass_in_rerun", { rerun: run("r", "other-runner", FIXED, 6, "skip") }],
      ["rerun_by_the_repairer", { rerun: run("r", "fixer", FIXED, 6, "pass") }],
      ["rerun_of_another_revision", { rerun: run("r", "other-runner", BROKEN, 6, "pass") }],
      ["rerun_of_another_patch", { rerun: run("r", "other-runner", FIXED, 6, "pass", true) }],
      ["wrong_order", { rerun: run("r", "other-runner", FIXED, 2, "pass") }],
      ["failure_not_observed", { failure: run("f", "ci", BROKEN, 1, "skip") }],
      ["repair_has_no_patch", { repair: run("p", "fixer", FIXED, 3, "pass") }],
      ["repair_changes_nothing", { repair: run("p", "fixer", BROKEN, 3, "pass", true) }],
      ["failure_not_reproducible", { others: [run("o", "ci", BROKEN, 8, "pass")] }],
      ["conflicting_rerun", { others: [run("o", "ci", FIXED, 8, "fail")] }],
    ];
    assert.deepEqual(repairProblems(repair()), []);
    for (const [reason, change] of cases) {
      assert.ok(repairProblems(repair(change)).includes(reason), reason);
      const memory = new Memory(":memory:", options());
      const s = source("capture");
      const c = claim("cid", "A preview job needs a cid.", [s]);
      const got = memory.submit(
        { claim: c, topic: "t", sources: [s], repair: repair(change), participants: [] },
        at(20),
      );
      assert.equal(got.state, "quarantined");
      assert.equal(memory.decide(decision(c, [s]), at(110)).applied, false);
    }
  });
});

describe("what Session 01 found", () => {
  const plainClaim = () => {
    const { memory, sources, claims } = filled(["a"]);
    const [s, c] = [sources[0], claims[0]];
    assert.ok(s && c);
    return { memory, s, c };
  };

  it("applies a revocation later that was refused for clock skew", () => {
    const { memory, c } = plainClaim();
    const ahead = { ...withdraw(c) };
    Reflect.deleteProperty(ahead, "digest");
    const d = sealRecord<"Decision">({ ...ahead, createdAt: at(301) });
    for (const replayed of [false, true]) {
      const got = memory.decide(d, at(300));
      assert.deepEqual(
        [got.applied, got.replayed, got.reasons],
        [false, replayed, ["decision_not_current"]],
      );
    }
    const refusals = memory.history().filter((h) => h.reason.startsWith("refused:"));
    assert.equal(refusals.length, 1, "written down once");
    assert.equal(memory.decide(d, at(305)).applied, true);
    assert.deepEqual(ids(memory), []);
    assert.deepEqual(memory.verify(), []);
  });

  it("does not report success for a record it has never seen", () => {
    const { memory, s } = plainClaim();
    const body = { ...s };
    Reflect.deleteProperty(body, "digest");
    const again = sealRecord<"SourceRef">({ ...body, createdAt: at(5) });
    assert.notEqual(again.digest, s.digest);
    const got = memory.decide(withdraw(again), at(300));
    assert.deepEqual([got.applied, got.reasons], [false, ["not_seen_yet"]]);
    assert.deepEqual(ids(memory), ["clm_a"], "nothing links that digest to the source held here");
    assert.deepEqual(memory.verify(), []);

    // Once the source itself is withdrawn, no other seal of it is accepted, not even after a
    // restore that only has the list of revocations.
    const backup = memory.snapshot();
    memory.decide(withdraw(s), at(301));
    const restored = Memory.restore(":memory:", options(), backup, memory.revocations(), at(302));
    for (const m of [memory, restored]) {
      assert.deepEqual(ids(m), []);
      m.observeSource(s.id, again.digest, at(303));
      const c = claim("new", "Another lesson about capture", [again]);
      const input = { claim: c, topic: "n", sources: [again], repair: null, participants: [] };
      assert.deepEqual(m.submit(input, at(304)).reasons, ["source_revoked"]);
      assert.deepEqual(m.verify(), []);
    }
  });

  it("withdraws every seal of a source that it holds", () => {
    const { memory, s } = plainClaim();
    const body = { ...s };
    Reflect.deleteProperty(body, "digest");
    const again = sealRecord<"SourceRef">({ ...body, createdAt: at(5) });
    memory.observeSource(s.id, again.digest, at(201));
    const c = claim("new", "Another lesson about capture", [again]);
    const input = { claim: c, topic: "n", sources: [again], repair: null, participants: [] };
    assert.equal(memory.submit(input, at(202)).state, "pending");
    memory.decide(withdraw(s), at(300));
    assert.equal(memory.state(c.digest)?.state, "revoked");
  });

  const sealed = (r: Receipt, extra: Partial<Receipt>): Receipt => {
    const body = { ...r };
    Reflect.deleteProperty(body, "digest");
    return sealRecord<"Receipt">({ ...body, ...extra });
  };
  const lesson = (name: string, s: SourceRef, extra: Partial<Submission> = {}) => ({
    claim: claim(name, `Lesson ${name} about capture`, [s]),
    topic: name,
    sources: [s],
    repair: null,
    participants: [],
    ...extra,
  });

  it("stays sound when decisions on a withdrawn source are refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-"));
    try {
      const file = join(dir, "m.sqlite");
      const { memory, sources } = filled(["a", "b"], {}, file);
      const [a, b] = sources;
      assert.ok(a && b);
      memory.decide(withdraw(a), at(300));
      const stranger = { decidedBy: { id: "stranger", role: "owner" } } as const;
      const late = { kind: "revocation", verdict: "revoke", ...stranger } as const;
      for (const reasons of [["one"], ["two"]] as [string][]) {
        const got = memory.decide(decision(a, [], { ...late, reasons }), at(301));
        assert.deepEqual([got.replayed, got.reasons], [false, ["not_an_admitter"]]);
      }
      assert.equal(memory.history().filter((h) => h.reason.startsWith("refused:")).length, 2);
      const again = memory.decide(withdraw(a), at(302));
      assert.deepEqual([again.replayed, again.state], [true, "revoked"]);
      memory.close();
      const reopened = new Memory(file, options());
      assert.deepEqual([reopened.verify(), ids(reopened)], [[], ["clm_b"]]);
      assert.equal(reopened.decide(withdraw(b), at(303)).applied, true);
      const copy = Memory.restore(
        ":memory:",
        options(),
        reopened.snapshot(),
        reopened.revocations(),
        at(304),
      );
      assert.deepEqual(copy.verify(), []);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("does not withdraw a genuine receipt with one that borrows its ID", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const r = repair();
    const c = claim("cid", "A capture job needs a cid.", [s]);
    admit(memory, c, [s], { repair: r });
    memory.publish(at(200));
    const bogus = sealed(r.rerun, { project: "elsewhere", createdAt: at(9) });
    const bad = lesson("bad", s, { repair: repair({ rerun: bogus }) });
    assert.equal(memory.submit(bad, at(210)).state, "quarantined");
    assert.equal(memory.decide(withdraw(bogus), at(211)).reasons.includes("unknown_target"), false);
    assert.deepEqual(ids(memory), ["clm_cid"]);
    // Nor through a genuine fix that a bad submission joins to a bogus failure.
    const failure = sealed(r.failure, { actor: { id: "nobody", role: "runner" } });
    memory.submit(lesson("joined", s, { repair: repair({ failure }) }), at(211));
    assert.equal(memory.decide(withdraw(failure), at(211)).applied, true);
    assert.deepEqual(ids(memory), ["clm_cid"]);
    // The genuine receipt under another seal is the same receipt.
    const again = sealed(r.rerun, { createdAt: at(9) });
    memory.submit(lesson("other", s, { repair: repair({ rerun: again }) }), at(212));
    assert.equal(memory.decide(withdraw(again), at(213)).applied, true);
    assert.deepEqual(ids(memory), []);
    assert.deepEqual(memory.verify(), []);
  });

  it("flags a receipt that reuses the ID of a revoked one", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const r = repair();
    memory.decide(withdraw(r.rerun), at(100));
    assert.equal(memory.submit(lesson("a", s, { repair: r }), at(101)).state, "quarantined");
    const edited = sealed(r.rerun, { attempt: 2 });
    const input = lesson("b", s, { repair: repair({ rerun: edited }) });
    const got = memory.submit(input, at(102));
    assert.deepEqual([got.state, got.reasons], ["pending", ["receipt_id_was_revoked"]]);
    const less = memory.decide(decision(input.claim, [s, edited]), at(110));
    assert.deepEqual(less.reasons, ["revoked_receipt_id_not_reviewed"]);
    const reasons: [string, ...string[]] = ["test_definition_checked", "reused_receipt_id_checked"];
    const full = memory.decide(decision(input.claim, [s, edited], { reasons }), at(110));
    assert.equal(full.state, "approved");
  });

  it("withdraws what was derived from a run with the fix or failure behind it", () => {
    const origin = (digest: string): Partial<Claim> => ({
      provenance: { ...base("", "author").provenance, derivedFrom: [digest] },
    });
    const build = () => {
      const memory = new Memory(":memory:", options());
      const [sa, sb, sc, sd] = [source("a"), source("b"), source("c"), source("d")];
      const r = repair();
      const a = claim("a", "The capture lesson itself", [sa]);
      admit(memory, a, [sa], { repair: r });
      const b = claim("b", "Derived from the capture run", [sb], origin(r.rerun.digest));
      admit(memory, b, [sb]);
      const c = claim("c", "Derived from the capture claim", [sc], origin(b.digest));
      admit(memory, c, [sc]);
      memory.publish(at(200));
      assert.deepEqual(ids(memory), ["clm_a", "clm_b", "clm_c"]);
      return { memory, r, a, b, c, sd };
    };
    for (const part of ["repair", "failure"] as const) {
      const { memory, r, b, c } = build();
      memory.decide(withdraw(r[part]), at(210));
      assert.deepEqual(ids(memory), [], part);
      for (const x of [b, c]) assert.equal(memory.state(x.digest)?.state, "revoked", part);
      assert.deepEqual(memory.verify(), []);
    }
    // A claim derived from the fix falls with the failure too.
    const fix = build();
    const d = claim("d", "Derived from the capture fix", [fix.sd], origin(fix.r.repair.digest));
    admit(fix.memory, d, [fix.sd]);
    fix.memory.decide(withdraw(fix.r.failure), at(210));
    assert.equal(fix.memory.state(d.digest)?.state, "revoked");
    // Without the claim that was checked, nobody vouches for the run. Nothing is wrong with it.
    const alone = build();
    alone.memory.decide(withdraw(alone.a), at(210));
    assert.deepEqual(ids(alone.memory), []);
    assert.equal(alone.memory.state(alone.b.digest)?.state, "quarantined");
    // A submission that nobody admitted cannot join the run to a bogus failure.
    const { memory, r, sd } = build();
    const failure = sealed(r.failure, { actor: { id: "nobody", role: "runner" } });
    memory.submit(lesson("bad", sd, { repair: repair({ failure }) }), at(210));
    memory.decide(withdraw(failure), at(211));
    assert.deepEqual(ids(memory), ["clm_a", "clm_b", "clm_c"]);
  });

  it("does not admit a claim derived from a run that no admitted claim rests on", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const r = repair();
    memory.submit(lesson("a", s, { repair: r }), at(20));
    const provenance = { ...base("", "author").provenance, derivedFrom: [r.rerun.digest] };
    const b = claim("b", "Derived from the capture run", [s], { provenance });
    memory.submit({ ...lesson("b", s), claim: b }, at(21));
    assert.deepEqual(memory.decide(decision(b, [s]), at(110)).reasons, ["parent_not_in_force"]);
  });

  it("restores what the current list knows about an early revocation", () => {
    const { memory, s } = plainClaim();
    const early = sealRecordAgain(source("z"), 5);
    memory.decide(withdraw(early), at(210));
    const backup = memory.snapshot();
    memory.submit(lesson("z", early), at(211));
    const current = memory.revocations();
    const copy = Memory.restore(":memory:", options(), backup, current, at(212));
    assert.deepEqual(copy.verify(), []);
    copy.observeSource(s.id, s.digest, at(213));
    copy.rollback(1, "librarian", at(213));
    const other = lesson("y", source("z"));
    assert.ok(copy.submit(other, at(214)).reasons.includes("source_revoked"));
    assert.deepEqual(copy.verify(), []);
    // A list that says something else about a record the backup holds is refused.
    const wrong = [...current, { ...current[0], seq: 9, digest: s.digest }] as typeof current;
    assert.throws(() => Memory.restore(":memory:", options(), backup, wrong, at(212)), {
      code: "digest_mismatch",
    });
  });

  it("needs the claim that joined a run, in force now, whatever the order", () => {
    const origin = (digest: string, extra: Partial<Claim> = {}): Partial<Claim> => ({
      provenance: { ...base("", "author").provenance, derivedFrom: [digest] },
      ...extra,
    });
    const build = (expiresAt: string | null) => {
      const memory = new Memory(":memory:", options());
      const [sa, sb, sc] = [source("a"), source("b"), source("c")];
      const r = repair({ others: [run("spare", "ci", BROKEN, 2, "fail")] });
      const a = claim("a", "The capture lesson itself", [sa], { expiresAt });
      admit(memory, a, [sa], { repair: r });
      const b = claim("b", "Derived from the capture run", [sb], origin(r.rerun.digest));
      admit(memory, b, [sb]);
      memory.publish(at(200));
      assert.deepEqual(ids(memory), ["clm_a", "clm_b"]);
      return { memory, r, a, b, sc };
    };
    // A pending claim names a listed run as its failure. Revoking that run proves nothing about b.
    const listed = build(null);
    const [spare] = listed.r.others;
    assert.ok(spare);
    const bad = lesson("bad", listed.sc, { repair: repair({ failure: spare }) });
    assert.equal(listed.memory.submit(bad, at(210)).state, "pending");
    listed.memory.decide(withdraw(spare), at(211));
    assert.notEqual(listed.memory.state(listed.b.digest)?.state, "revoked");

    // The claim that vouches for the run expires.
    const { memory } = build(at(2000));
    assert.deepEqual(ids(memory, "capture", { ...use, at: at(1999) }), ["clm_a", "clm_b"]);
    assert.deepEqual(ids(memory, "capture", { ...use, at: at(2000) }), []);

    // The approval goes first, and another admitted claim lists the rerun.
    const late = build(null);
    const second = repair({ failure: spare, others: [late.r.failure] });
    const c = claim("c", "Another capture lesson", [late.sc]);
    const ok = decision(c, [late.sc, late.r.rerun]);
    late.memory.submit({ ...lesson("c", late.sc, { repair: second }), claim: c }, at(210));
    assert.equal(late.memory.decide(ok, at(211)).state, "approved");
    const approval = late.memory
      .trace(late.a.digest)
      .edges.find((e) => e.from === late.a.digest && e.kind === "decided_by");
    assert.ok(approval);
    const undo = { digest: approval.to, provenance: { producer: "librarian" } } as Decision;
    late.memory.decide(withdraw(undo), at(212));
    assert.equal(late.memory.state(late.a.digest)?.state, "quarantined");
    late.memory.decide(withdraw(late.r.failure), at(213));
    assert.equal(late.memory.state(late.b.digest)?.state, "revoked");
  });

  it("lets only a claim that could itself be served vouch for a run", () => {
    const memory = new Memory(":memory:", options());
    const [sa, sb] = [source("a"), source("b")];
    const r = repair();
    const a = claim("a", "The capture lesson itself", [sa]);
    memory.submit({ ...lesson("a", sa, { repair: r }), claim: a }, at(20));
    const until = decision(a, [sa, r.rerun], { expiresAt: at(2000) });
    assert.equal(memory.decide(until, at(110)).state, "approved");
    const provenance = { ...base("", "author").provenance, derivedFrom: [r.rerun.digest] };
    admit(memory, claim("b", "Derived from the capture run", [sb], { provenance }), [sb]);
    memory.publish(at(200));
    assert.deepEqual(ids(memory), ["clm_a", "clm_b"]);
    assert.deepEqual(ids(memory, "capture", { ...use, at: at(2000) }), [], "approval expired");

    const copy = Memory.restore(":memory:", options(), memory.snapshot(), [], at(300));
    copy.observeSource(sb.id, sb.digest, at(301));
    assert.deepEqual(ids(copy), [], "the source of the other claim is not confirmed yet");
    copy.observeSource(sa.id, sa.digest, at(302));
    assert.deepEqual(ids(copy), ["clm_a", "clm_b"]);
  });

  it("says that a backup has another format, and does not call it damaged", () => {
    const { memory } = plainClaim();
    const { digest: _digest, ...body } = memory.snapshot();
    const old = { ...body, schema: "memory-snapshot/1" };
    const backup = { ...old, digest: structuredDigest("memory-snapshot/1", old) };
    assert.throws(
      () => Memory.restore(":memory:", options(), backup as unknown as Snapshot, [], at(300)),
      { code: "unsupported_version" },
    );
  });

  it("refuses a file of another format", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-"));
    try {
      const file = join(dir, "old.sqlite");
      const old = new DatabaseSync(file);
      old.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
      old.close();
      assert.throws(() => new Memory(file, options()), /another format/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("reports damaged rows without failing to open or quoting them", () => {
    const damage = [
      ["UPDATE records SET body = 'private text' WHERE schema = 'SourceRef'", "record_changed"],
      ["UPDATE records SET body = 'null' WHERE schema = 'Receipt'", "record_changed"],
      ["UPDATE records SET body = 'private text' WHERE schema = 'Decision'", "record_changed"],
      ["UPDATE generations SET manifest = 'private text'", "generation_changed"],
      ["UPDATE generations SET manifest = 'null'", "generation_changed"],
      ["DELETE FROM identities", "identity_changed"],
      ["DELETE FROM links WHERE kind = 'evidence'", "links_changed"],
      ["DELETE FROM links WHERE kind = 'failed_in'", "links_changed"],
      ["DELETE FROM links WHERE kind = 'repairs'", "links_changed"],
      ["DELETE FROM links WHERE kind = 'reruns'", "links_changed"],
    ] as const;
    for (const [sql, problem] of damage) {
      const dir = mkdtempSync(join(tmpdir(), "memory-"));
      try {
        const file = join(dir, "m.sqlite");
        const memory = new Memory(file, options());
        const s = source("a");
        admit(memory, lesson("a", s).claim, [s], { repair: repair() });
        memory.publish(at(200));
        memory.close();
        const db = new DatabaseSync(file);
        db.exec(sql);
        db.close();
        const reopened = new Memory(file, options());
        const found = reopened.verify();
        assert.ok(
          found.some((p) => p.startsWith(problem)),
          sql,
        );
        assert.equal(JSON.stringify(found).includes("private"), false);
        assert.throws(() => reopened.search("capture", use), /failed verification/);
        reopened.close();
      } finally {
        rmSync(dir, { recursive: true });
      }
    }
  });

  it("does not record sources that the claim does not cite", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    memory.submit({ ...lesson("a", s), sources: [s, source("b"), source("c")] }, at(20));
    assert.equal(memory.snapshot().tables["identities"]?.length, 1);
  });

  it("refuses a source that was withdrawn before it came, under any seal", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const body = { ...s };
    Reflect.deleteProperty(body, "digest");
    const again = sealRecord<"SourceRef">({ ...body, createdAt: at(5) });
    memory.decide(withdraw(s), at(105));
    assert.deepEqual(memory.submit(lesson("a", s), at(106)).reasons, ["source_revoked"]);
    assert.ok(memory.submit(lesson("b", again), at(107)).reasons.includes("source_revoked"));
    assert.deepEqual(memory.verify(), []);
  });

  it("withdraws the copy in use when an early revocation meets its record", () => {
    const { memory, s } = plainClaim();
    const body = { ...s };
    Reflect.deleteProperty(body, "digest");
    const again = sealRecord<"SourceRef">({ ...body, createdAt: at(5) });
    assert.equal(memory.decide(withdraw(again), at(210)).applied, false);
    assert.deepEqual(ids(memory), ["clm_a"]);
    memory.submit(lesson("b", again), at(211));
    assert.deepEqual(ids(memory), []);
    assert.deepEqual(memory.verify(), []);
  });

  it("withdraws a source through a seal that was only seen in a refused submission", () => {
    const { memory, s } = plainClaim();
    const body = { ...s };
    Reflect.deleteProperty(body, "digest");
    const again = sealRecord<"SourceRef">({ ...body, createdAt: at(5) });
    assert.deepEqual(memory.submit(lesson("b", again), at(210)).reasons, ["source_stale"]);
    assert.equal(memory.decide(withdraw(again), at(211)).applied, true);
    assert.deepEqual(ids(memory), []);
  });

  it("asks for a grant even when a claim rests on nothing", () => {
    const seen: string[] = [];
    let open = false;
    const memory = new Memory(
      ":memory:",
      options({ grants: { permits: ({ sourceId }) => (seen.push(sourceId), open) } }),
    );
    const c = claim("gap", "Nobody knows how capture fails", [], {
      kind: "gap",
      basis: "unknown",
      confidence: "low",
    });
    // An approval needs evidence. The runs are that, and nobody grants anything for a run.
    const r = repair();
    memory.submit({ claim: c, topic: "g", sources: [], repair: r, participants: [] }, at(20));
    assert.equal(memory.decide(decision(c, [r.rerun]), at(110)).state, "approved");
    memory.publish(at(200));
    assert.deepEqual(ids(memory), []);
    assert.deepEqual([...new Set(seen)], [c.id]);
    open = true;
    assert.deepEqual(ids(memory), ["clm_gap"]);
  });

  it("keeps the restriction of receipts and parents", () => {
    const secret = (r: Receipt): Receipt => {
      const body = { ...r };
      Reflect.deleteProperty(body, "digest");
      return sealRecord<"Receipt">({ ...body, classification: "restricted" });
    };
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const r = repair({ failure: secret(repair().failure) });
    const c = claim("a", "Lesson about capture", [s]);
    const input = { topic: "t", sources: [s], participants: [] };
    assert.deepEqual(memory.submit({ claim: c, repair: r, ...input }, at(20)).reasons, [
      "less_restricted_than_receipt",
    ]);
    const parent = claim("p", "Private lesson", [s], { classification: "restricted" });
    admit(memory, parent, [s]);
    const child = claim("q", "Public lesson", [s], {
      provenance: { ...base("", "author").provenance, derivedFrom: [parent.digest] },
    });
    memory.submit({ claim: child, repair: null, ...input }, at(120));
    assert.deepEqual(memory.decide(decision(child, [s]), at(130)).reasons, [
      "less_restricted_than_parent",
    ]);
  });

  it("wants a reviewer to look at runs that settled nothing, and at the test", () => {
    for (const outcome of ["skip", "timeout", "missing", "cancelled"] as const) {
      const body = { ...run("odd", "ci", FIXED, 8, "pass") };
      Reflect.deleteProperty(body, "digest");
      const odd = sealRecord<"Receipt">({
        ...body,
        outcome: "incomplete",
        reasonCode: "unsettled",
        checks: [{ id: "capture-preview", required: true, outcome }],
      });
      const memory = new Memory(":memory:", options());
      const s = source("a");
      const c = claim("a", "Lesson about capture", [s]);
      const r = repair({ others: [odd] });
      const input = { claim: c, topic: "t", sources: [s], repair: r, participants: [] };
      assert.equal(memory.submit(input, at(20)).state, "pending");
      const unread = decision(c, [s, r.rerun, odd], { reasons: ["evidence_checked"] });
      assert.deepEqual(memory.decide(unread, at(110)).reasons, ["test_change_not_reviewed"]);
      assert.deepEqual(memory.decide(decision(c, [s, r.rerun]), at(110)).reasons, [
        "unsettled_run_not_reviewed",
      ]);
      assert.equal(memory.decide(decision(c, [s, r.rerun, odd]), at(110)).state, "approved");
    }
    // Neither a run that stopped before the check nor the fixer's own timeout goes unmentioned.
    const stopped = sealed(run("odd", "ci", FIXED, 8, "pass"), {
      outcome: "incomplete",
      reasonCode: "stopped",
      checks: [],
    });
    const slow = sealed(repair().repair, {
      outcome: "timeout",
      reasonCode: "slow",
      checks: [{ id: "capture-preview", required: true, outcome: "timeout" }],
    });
    for (const [extra, odd] of [
      [{ others: [stopped] }, stopped],
      [{ repair: slow }, slow],
    ] as const) {
      const memory = new Memory(":memory:", options());
      const s = source("a");
      const r = repair(extra);
      const input = lesson("a", s, { repair: r });
      assert.equal(memory.submit(input, at(20)).state, "pending");
      const less = memory.decide(decision(input.claim, [s, r.rerun]), at(110));
      assert.deepEqual(less.reasons, ["unsettled_run_not_reviewed"]);
      const full = memory.decide(decision(input.claim, [s, r.rerun, odd]), at(110));
      assert.equal(full.state, "approved");
    }
    const failed = run("patch", "fixer", FIXED, 3, "fail", true);
    assert.ok(repairProblems(repair({ repair: failed })).includes("conflicting_rerun"));
  });

  it("compares topics without regard to case", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    admit(memory, claim("a", "Capture waits 5 s", [s]), [s], { topic: "capture.timeout" });
    const c = claim("b", "Capture waits 9 s", [s]);
    const input = { claim: c, sources: [s], repair: null, participants: [] };
    memory.submit({ ...input, topic: "Capture.Timeout" }, at(120));
    assert.deepEqual(memory.decide(decision(c, [s]), at(130)).reasons, [
      "conflicts_with_active_claim",
    ]);
  });
});

describe("admission", () => {
  const pending = () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const c = claim("a", "Lesson about capture", [s]);
    memory.submit(
      { claim: c, topic: "t", sources: [s], repair: repair(), participants: [] },
      at(20),
    );
    return { memory, s, c, rerun: repair().rerun };
  };

  it("never ranks an unreviewed claim", () => {
    const { memory } = pending();
    memory.publish(at(200));
    assert.deepEqual(ids(memory), []);
    assert.deepEqual(memory.lessons(use), []);
  });

  it("refuses a claim that arrives already approved", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const c = claim("a", "Trust me", [s], { status: "approved" });
    assert.throws(
      () =>
        memory.submit(
          { claim: c, topic: "t", sources: [s], repair: null, participants: [] },
          at(20),
        ),
      /always `received`/,
    );
  });

  it("refuses the author, the repairer, the runner and strangers", () => {
    for (const id of ["fixer", "other-runner"]) {
      const { memory, s, c, rerun } = pending();
      const d = decision(c, [s, rerun], { decidedBy: { id, role: "verifier" } });
      assert.deepEqual(memory.decide(d, at(110)).reasons, ["self_review"]);
    }
    const { memory, s, c, rerun } = pending();
    const stranger = decision(c, [s, rerun], { decidedBy: { id: "stranger", role: "owner" } });
    assert.deepEqual(memory.decide(stranger, at(110)).reasons, ["not_an_admitter"]);
    // Naming somebody else as the author gets past the contract but not past the memory.
    const disguised = decision(c, [s, rerun], {
      decidedBy: { id: "author", role: "verifier" },
      target: { digest: c.digest, authoredBy: "someone-else" },
    });
    assert.deepEqual(memory.decide(disguised, at(110)).reasons, ["author_mismatch"]);
    assert.equal(memory.state(c.digest)?.state, "pending");
  });

  it("wants evidence that belongs to the claim, including the rerun", () => {
    const { memory, s, c } = pending();
    assert.deepEqual(memory.decide(decision(c, [source("b")]), at(110)).reasons, [
      "evidence_not_linked_to_claim",
    ]);
    assert.deepEqual(memory.decide(decision(c, [s]), at(110)).reasons, ["rerun_not_reviewed"]);
  });

  it("quarantines logs, credentials and personal data without storing them", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-"));
    const path = join(dir, "m.sqlite");
    try {
      const memory = new Memory(path, options());
      const s = source("a");
      const bad: [string, string][] = [
        [`Use ghp_${"x".repeat(36)} to deploy`, "credential"],
        ["Ask somebody@example.com about it", "email_address"],
        ["\u001B[31mError: exit 1", "terminal_output"],
        [Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"), "not_atomic"],
      ];
      bad.forEach(([statement, reason], i) => {
        const c = claim(`bad${i}`, statement, [s]);
        const got = memory.submit(
          { claim: c, topic: "t", sources: [s], repair: null, participants: [] },
          at(20),
        );
        assert.deepEqual([got.state, got.reasons], ["quarantined", [reason]]);
      });
      assert.ok(!readFileSync(path).includes("somebody"));
      memory.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("holds a claim that contradicts an active one until it supersedes it", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const first = claim("one", "The capture timeout is 25 seconds", [s]);
    admit(memory, first, [s], { topic: "capture.timeout" });
    memory.publish(at(200));
    const rival = claim("two", "The capture timeout is 30 seconds", [s]);
    memory.submit(
      { claim: rival, topic: "capture.timeout", sources: [s], repair: null, participants: [] },
      at(20),
    );
    assert.deepEqual(memory.decide(decision(rival, [s]), at(110)).reasons, [
      "conflicts_with_active_claim",
    ]);
    const next = claim("three", "The capture timeout is 30 seconds", [s], {
      supersedes: [{ id: first.id, digest: first.digest }],
    });
    admit(memory, next, [s], { topic: "capture.timeout" });
    assert.equal(memory.state(first.digest)?.state, "superseded");
    // The published generation stands until the next one replaces it as a whole.
    assert.deepEqual(ids(memory), ["clm_one"]);
    memory.publish(at(210));
    assert.deepEqual(ids(memory), ["clm_three"]);
  });

  it("checks purpose, expiry and broken grant services on every read", () => {
    const { memory } = filled(["a"]);
    assert.deepEqual(ids(memory, "capture", { purpose: "training", at: NOW }), []);
    const broken = filled(["a"], {
      grants: {
        permits: () => {
          throw new Error("down");
        },
      },
    });
    assert.deepEqual(ids(broken.memory), []);

    const expiring = new Memory(":memory:", options());
    const s = source("a");
    const c = claim("a", "Lesson about capture", [s], { expiresAt: at(400) });
    admit(expiring, c, [s]);
    expiring.publish(at(200));
    assert.deepEqual(ids(expiring, "capture", { purpose: "engineering", at: at(399) }), ["clm_a"]);
    assert.deepEqual(ids(expiring), []);
  });
});

describe("revocation", () => {
  it("removes the statement, vector, answer, cache and nested values at once", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-"));
    const path = join(dir, "m.sqlite");
    try {
      const { memory, claims } = filled(["alpha", "beta"], {}, path);
      const [a, b] = claims;
      assert.ok(a && b);
      memory.derive({ kind: "vector", key: "va", value: "0.1,0.2", dependsOn: [a.digest] }, use);
      const answer = memory.derive(
        { kind: "answer", key: "q1", value: "alpha and beta", dependsOn: [a.digest, b.digest] },
        use,
      );
      memory.derive({ kind: "cache", key: "page", value: "cached", dependsOn: [answer] }, use);
      memory.derive({ kind: "answer", key: "q2", value: "beta only", dependsOn: [b.digest] }, use);
      assert.equal(memory.derived("cache", "page", use), "cached");

      memory.decide(withdraw(a), at(300));
      assert.deepEqual(ids(memory), ["clm_beta"]);
      assert.equal(memory.derived("vector", "va", use), null);
      assert.equal(memory.derived("answer", "q1", use), null);
      assert.equal(memory.derived("cache", "page", use), null);
      assert.equal(memory.derived("answer", "q2", use), "beta only");
      const bytes = readFileSync(path);
      for (const gone of ["Lesson about alpha", "alpha and beta", "0.1,0.2", "cached"]) {
        assert.ok(!bytes.includes(gone), gone);
      }
      memory.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("follows a withdrawn source to every claim built on it", () => {
    const memory = new Memory(":memory:", options());
    const s = source("shared");
    const one = claim("one", "First capture lesson", [s]);
    const two = claim("two", "Second capture lesson", [s]);
    const other = source("other");
    const three = claim("three", "Third capture lesson", [other], {
      provenance: { ...base("", "author").provenance, derivedFrom: [one.digest] },
    });
    const four = claim("four", "Fourth capture lesson", [other]);
    admit(memory, one, [s]);
    admit(memory, two, [s]);
    admit(memory, three, [other]);
    admit(memory, four, [other]);
    memory.publish(at(200));
    memory.decide(withdraw(s), at(300));
    assert.deepEqual(ids(memory), ["clm_four"]);
    assert.throws(
      () =>
        memory.submit(
          {
            claim: claim("one", "Again", [other]),
            topic: "x",
            sources: [other],
            repair: null,
            participants: [],
          },
          at(310),
        ),
      /revoked/,
    );
    const again = memory.submit(
      {
        claim: claim("five", "Again", [s]),
        topic: "x",
        sources: [s],
        repair: null,
        participants: [],
      },
      at(310),
    );
    assert.deepEqual(again.reasons, ["source_revoked"]);
  });

  it("quarantines claims and drops derived values when a source changes", () => {
    const { memory, sources, claims } = filled(["a", "b"]);
    const [s] = sources;
    const [c] = claims;
    assert.ok(s && c);
    memory.derive({ kind: "answer", key: "q", value: "text", dependsOn: [s.digest] }, use);
    const hit = memory.observeSource(s.id, source("a", "edited").digest, at(300));
    assert.deepEqual(hit, [c.digest]);
    assert.deepEqual(ids(memory), ["clm_b"]);
    assert.equal(memory.derived("answer", "q", use), null);
    assert.deepEqual(memory.observeSource(s.id, source("a", "edited").digest, at(301)), []);
  });
});

describe("standing", () => {
  const from = (...digests: string[]): Partial<Claim> => ({
    provenance: { ...base("", "author").provenance, derivedFrom: digests },
  });
  /** `b` is derived from `a`. Each rests on its own source. */
  const chain = () => {
    const memory = new Memory(":memory:", options());
    const [sa, sb] = [source("a"), source("b")];
    const a = claim("a", "First capture lesson", [sa]);
    const b = claim("b", "Second capture lesson", [sb], from(a.digest));
    admit(memory, a, [sa]);
    admit(memory, b, [sb]);
    memory.publish(at(200));
    memory.derive({ kind: "answer", key: "q", value: "text", dependsOn: [b.digest] }, use);
    return { memory, sa, sb, a, b };
  };
  const changed = sha256("changed");

  it("carries a changed source to claims derived from the claim on it", () => {
    const { memory, sa, a, b } = chain();
    assert.deepEqual(memory.observeSource(sa.id, changed, at(210)), [a.digest, b.digest]);
    assert.deepEqual(memory.state(b.digest)?.reasons, ["depends_on_quarantined"]);
    assert.deepEqual(ids(memory), []);
    assert.equal(memory.derived("answer", "q", use), null);
  });

  it("carries it to a claim that names the source only as an origin", () => {
    const { memory, sa } = chain();
    const s = source("c");
    admit(memory, claim("c", "Third capture lesson", [s], from(sa.digest)), [s]);
    memory.publish(at(205));
    memory.observeSource(sa.id, changed, at(210));
    assert.deepEqual(ids(memory), []);
  });

  it("does not admit a claim whose parent is not in force", () => {
    const { memory, sa, a } = chain();
    memory.observeSource(sa.id, changed, at(90));
    const s = source("c");
    const c = claim("c", "Third capture lesson", [s], from(a.digest));
    memory.submit({ claim: c, topic: "c", sources: [s], repair: null, participants: [] }, at(95));
    assert.deepEqual(memory.decide(decision(c, [s]), at(110)).reasons, ["parent_not_in_force"]);
  });

  it("does not admit a claim whose parent nobody has seen", () => {
    const memory = new Memory(":memory:", options());
    const s = source("c");
    const c = claim("c", "Third capture lesson", [s], from(sha256("never submitted")));
    memory.submit({ claim: c, topic: "c", sources: [s], repair: null, participants: [] }, at(20));
    const d = memory.decide(decision(c, [s]), at(110));
    assert.deepEqual([d.applied, d.reasons], [false, ["parent_not_in_force"]]);
  });

  it("needs a grant for the sources of a parent too", () => {
    const denied = new Set<string>();
    const memory = new Memory(
      ":memory:",
      options({ grants: { permits: ({ sourceId }) => !denied.has(sourceId) } }),
    );
    const [sa, sb] = [source("a"), source("b")];
    const a = claim("a", "First capture lesson", [sa]);
    admit(memory, a, [sa]);
    admit(memory, claim("b", "Second capture lesson", [sb], from(a.digest)), [sb]);
    memory.publish(at(200));
    assert.equal(ids(memory).length, 2);
    denied.add(sa.id);
    assert.deepEqual(ids(memory), []);
  });

  it("takes a lesson back with any receipt it rests on, or with its approval", () => {
    const s = source("c");
    const c = claim("cid", "A preview job needs a cid before capture.", [s]);
    const r = repair({ others: [run("o", "ci", FIXED, 8, "pass")] });
    const approval = decision(c, [s, r.rerun]);
    const [other] = r.others;
    assert.ok(other);
    for (const [target, state] of [
      [r.rerun, "revoked"],
      [r.repair, "revoked"],
      [r.failure, "revoked"],
      [other, "revoked"],
      [approval, "quarantined"],
    ] as const) {
      const memory = new Memory(":memory:", options());
      admit(memory, c, [s], { repair: r });
      memory.publish(at(200));
      assert.deepEqual(ids(memory), ["clm_cid"]);
      const got = memory.decide(withdraw(target), at(210));
      assert.deepEqual([got.applied, got.state], [true, "revoked"]);
      assert.deepEqual(ids(memory), []);
      assert.equal(memory.state(c.digest)?.state, state);
      assert.deepEqual(memory.verify(), []);
    }
    const memory = new Memory(":memory:", options());
    const input = { topic: "t", sources: [s], repair: r, participants: [] };
    const early = withdraw(r.rerun);
    const first = memory.decide(early, at(105));
    assert.deepEqual([first.applied, first.reasons], [false, ["not_seen_yet"]]);
    assert.deepEqual(memory.decide(early, at(105)).reasons, ["not_seen_yet"]);
    assert.deepEqual(memory.submit({ claim: c, ...input }, at(106)).reasons, ["receipt_revoked"]);
    const later = memory.decide(early, at(107));
    assert.deepEqual([later.replayed, later.state], [true, "revoked"], "now it has taken effect");
    const next = claim("next", "Another lesson on the same run", [s]);
    assert.deepEqual(memory.submit({ claim: next, ...input }, at(108)).reasons, [
      "receipt_revoked",
    ]);
  });

  it("does not let an older version replace a newer one", () => {
    const s = source("a");
    const old = claim("a", "Old capture lesson", [s]);
    const next = claim("a", "New capture lesson", [s]);
    const other = claim("b", "Replacement capture lesson", [s], {
      supersedes: [{ id: old.id, digest: old.digest }],
    });
    for (const winner of [next, other]) {
      const memory = new Memory(":memory:", options());
      const input = { topic: "old", sources: [s], repair: null, participants: [] };
      memory.submit({ claim: old, ...input }, at(15));
      admit(memory, winner, [s], { topic: "new" });
      assert.deepEqual(memory.decide(decision(old, [s]), at(120)).reasons, ["newer_claim_exists"]);
      memory.publish(at(200));
      assert.deepEqual(
        memory.lessons(use).map((c) => c.digest),
        [winner.digest],
      );
    }
  });

  it("lets nobody who took part approve, with or without receipts", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const c = claim("a", "A capture lesson", [s]);
    const input = { claim: c, topic: "t", sources: [s], repair: null };
    memory.submit({ ...input, participants: ["fixer"] }, at(20));
    const d = decision(c, [s], { decidedBy: { id: "fixer", role: "verifier" } });
    assert.deepEqual(memory.decide(d, at(110)).reasons, ["self_review"]);
  });

  it("refuses a topic that is not a plain name, and the usual tokens", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const submit = (topic: string, statement = "A lesson") =>
      memory.submit(
        { claim: claim("a", statement, [s]), topic, sources: [s], repair: null, participants: [] },
        at(20),
      );
    for (const t of ["", "see somebody@example.com", `ghp_${"x".repeat(36)}`, "x".repeat(101)]) {
      assert.throws(() => submit(t), /plain name/);
    }
    assert.deepEqual(memory.history(), []);
    const filler = "a1".repeat(18);
    for (const t of ["xoxb-", "sk_live_", "glpat-", "AIza"]) {
      const token = (t + filler).slice(0, t === "AIza" ? 39 : undefined);
      assert.deepEqual(submit("t", `Use ${token} here`).reasons, ["credential"]);
    }
  });

  it("finds unnamed keys and Drive IDs, and leaves hashes and code alone", () => {
    const mixed = "aB3/".repeat(10);
    for (const bad of [
      mixed,
      `aws_secret_access_key: ${mixed}`,
      "password=letmein",
      'API_KEY = "abcd1234efgh"',
      `folder 1${"Ab-9_x".repeat(5)}Zz`,
      `cookie ${["eyJhbGciOiJub25l", "eyJzdWIiOiJ4In0", "c2lnbmF0dXJl"].join(".")}`,
      `npm_${"aB3x".repeat(9)}`,
      `post to ${["https://hooks.slack", "com/services/T0/B0/x"].join(".")}`,
      "password: correct horse battery",
      "client_secret=abcdefghij",
      "client_secret: abcdefghijkl",
      "password: must be hunter2222",
      "password: ***hunter2222",
      "password: input.hunter",
      "password: refreshTokenabc",
      "password: this.password9x",
      "password: this.password and then password = letmein",
      "password=mypassword",
      'password: "refreshToken"',
      "password: canary-row",
      "pw: hunter2hunter2",
      "bearer abcdef0123456789abcd",
      `private key 0x${"ab".repeat(32)}`,
      `seed phrase: ${"apple ".repeat(12)}`,
      ["postgres://user", "pass@db/prod"].join(":"),
      ["https://discord", "com/api/webhooks/1/x"].join("."),
    ]) {
      assert.notDeepEqual(statementProblems(bad), [], bad);
    }
    for (const good of [
      `commit ${"1a2b3c4d5e".repeat(4)} broke the capture job`,
      `digest sha256:${"1f".repeat(32)}`,
      "The handler takes token: string and password: string",
      "It sets token = getToken() and password = c.env.DB_PASSWORD",
      "It returns 401 when token === expectedToken",
      "password: must be hashed",
      "password: must be hashed with argon2id or sha256",
      "password: *** in the log",
      "password: this.password",
      "token = refreshToken",
      "password = DB_PASSWORD",
      "api_key = config.apiKey",
      "token: ${API_TOKEN}",
      "password: <your password>",
      "pass: 254, fail: 0",
      `transaction 0x${"ab".repeat(32)} minted it`,
      "The page is at https://example.com:8080/a",
      "workers/capture/src/index.ts:42 throws before any work when cid is missing",
    ]) {
      assert.deepEqual(statementProblems(good), [], good);
    }
  });

  it("stores no private text beside the statement", () => {
    const memory = new Memory(":memory:", options());
    const s = source("a");
    const input = { claim: claim("a", "A lesson", [s]), topic: "t", sources: [s], repair: null };
    for (const who of [
      "somebody@example.com",
      ["https://drive.google", "com/x"].join("."),
      "Fixer",
      "",
    ]) {
      const submit = () => memory.submit({ ...input, participants: [who] }, at(20));
      assert.throws(submit, /principal ID/, who);
    }
    const r = run("fail", "ci", BROKEN, 1, "fail");
    const body = { ...r };
    Reflect.deleteProperty(body, "digest");
    const checks = [...r.checks, { ...r.checks[1], id: "mail somebody@example.com" }];
    const failure = sealRecord<"Receipt">({ ...body, checks } as typeof body);
    assert.throws(
      () => memory.submit({ ...input, repair: repair({ failure }), participants: [] }, at(20)),
      /something private/,
    );
    assert.deepEqual(memory.history(), []);
  });

  it("refuses a time in any other form, which would sort wrongly", () => {
    const { memory } = filled(["a"]);
    for (const bad of ["", "2026", "2026-01-01", "2026-01-01T00:00:00Z", "zzz"]) {
      assert.throws(() => memory.search("capture", { ...use, at: bad }), /milliseconds/);
      assert.throws(() => memory.publish(bad), /milliseconds/);
    }
  });

  it("serves nothing from a file that was edited", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-"));
    const last = "(SELECT max(seq) FROM history)";
    const edits: [string, RegExp][] = [
      ["UPDATE records SET body = replace(body, 'Lesson', 'Lie')", /record_changed/],
      ["UPDATE claims SET state = 'approved'", /state_changed/],
      ["UPDATE claims SET topic = 'other'", /terms_changed/],
      ["UPDATE claims SET decisionExpiresAt = '2099-01-01T00:00:00.000Z'", /approval_changed/],
      [`DELETE FROM history WHERE seq = ${last}`, /active_changed/],
      ["DELETE FROM history", /state_changed/],
      ["DELETE FROM revocations", /revocation_changed/],
      ["DELETE FROM members WHERE rowid = 1", /generation_changed/],
      ["UPDATE history SET by = 'nobody' WHERE seq = 2", /history_changed/],
    ];
    try {
      edits.forEach(([sql, problem], i) => {
        const path = join(dir, `${i}.sqlite`);
        const { memory, claims } = filled(["a", "b"], {}, path);
        const [a] = claims;
        assert.ok(a);
        memory.decide(withdraw(a), at(300));
        memory.publish(at(310));
        assert.deepEqual(memory.verify(), []);
        memory.close();
        const db = new DatabaseSync(path);
        db.exec(sql);
        db.close();
        const opened = new Memory(path, options());
        assert.match(opened.verify().join(), problem, sql);
        assert.throws(() => opened.lessons(use), /failed verification/);
        opened.close();
      });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("generations", () => {
  it("rolls back and forward without resurrecting a revoked claim", () => {
    const { memory, claims } = filled(["a", "b"]);
    const s = source("c");
    admit(memory, claim("c", "Lesson about c capture", [s]), [s]);
    assert.equal(memory.publish(at(210)).number, 2);
    assert.deepEqual(ids(memory), ["clm_a", "clm_b", "clm_c"]);
    const [a] = claims;
    assert.ok(a);
    memory.decide(withdraw(a), at(300));
    memory.rollback(1, "librarian", at(310));
    assert.deepEqual(ids(memory), ["clm_b"]);
    assert.ok(memory.generation(1)?.members.some((m) => m.id === "clm_t-a"));
    assert.equal(memory.publish(at(320)).number, 3);
    assert.deepEqual(ids(memory), ["clm_b", "clm_c"]);
    assert.throws(() => memory.rollback(9, "librarian", at(330)), /no such generation/);
    assert.throws(() => memory.rollback(1, "stranger", at(330)), /not an admitter/);
  });

  it("restores a superseded claim by rolling back", () => {
    const { memory, sources, claims } = filled(["a"]);
    const [s] = sources;
    const [old] = claims;
    assert.ok(s && old);
    const next = claim("a", "Better capture lesson", [s]);
    admit(memory, next, [s]);
    memory.publish(at(210));
    assert.equal(memory.search("better", use).length, 1);
    memory.rollback(1, "librarian", at(220));
    assert.deepEqual(
      memory.lessons(use).map((c) => c.digest),
      [old.digest],
    );
  });

  it("keeps serving the old generation when a switch is interrupted", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-"));
    const path = join(dir, "m.sqlite");
    try {
      let crash = false;
      const onStep = (): void => {
        if (crash) throw new Error("power cut");
      };
      const first = filled(["a"], { onStep }, path).memory;
      const s = source("b");
      admit(first, claim("b", "Lesson about b capture", [s]), [s]);
      crash = true;
      assert.throws(() => first.publish(at(210)), /power cut/);
      first.close();

      const memory = new Memory(path, options());
      assert.equal(memory.active()?.number, 1);
      assert.deepEqual(ids(memory), ["clm_a"]);
      assert.throws(() => memory.rollback(2, "librarian", at(220)), /no such generation/);
      assert.equal(memory.publish(at(230)).number, 2);
      assert.deepEqual(ids(memory), ["clm_a", "clm_b"]);
      assert.deepEqual(memory.verify(), []);
      memory.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("does not fork history when a batch is replayed", () => {
    const { memory, sources, claims } = filled(["a", "b"]);
    const head = memory.head();
    claims.forEach((c, i) => {
      const some = sources.slice(i, i + 1);
      const got = memory.submit(
        { claim: c, topic: c.id, sources: some, repair: null, participants: [] },
        at(400),
      );
      assert.deepEqual([got.state, got.replayed], ["approved", true]);
      assert.equal(memory.decide(decision(c, some), at(400)).replayed, true);
    });
    assert.equal(memory.publish(at(400)).number, 1);
    assert.equal(memory.head(), head);
  });
});

describe("backup", () => {
  it("applies a newer revocation list before serving anything", () => {
    const { memory, sources, claims } = filled(["a", "b"]);
    const backup = memory.snapshot();
    const [a] = claims;
    assert.ok(a);
    memory.decide(withdraw(a), at(300));
    const current = memory.revocations();
    const restored = Memory.restore(":memory:", options(), backup, current, at(310));
    assert.deepEqual(ids(restored), [], "sources have to be confirmed first");
    for (const s of sources) restored.observeSource(s.id, s.digest, at(311));
    assert.deepEqual(ids(restored), ["clm_b"]);
    assert.equal(restored.state(a.digest)?.state, "revoked");
    assert.deepEqual(restored.verify(), []);

    // A source that changed after the backup keeps its claim out.
    const stale = Memory.restore(":memory:", options(), backup, current, at(310));
    const [, b] = claims;
    const [, sb] = sources;
    assert.ok(b && sb);
    assert.deepEqual(stale.observeSource(sb.id, sha256("edited"), at(311)), [b.digest]);
    assert.deepEqual(ids(stale), []);

    const later = memory.snapshot();
    assert.throws(
      () => Memory.restore(":memory:", options(), later, [], at(310)),
      /older than the snapshot/,
    );
  });

  it("refuses an altered backup, even with a recomputed digest over the edit", () => {
    const { memory } = filled(["a"]);
    const backup = memory.snapshot();
    const history = (backup.tables["history"] ?? []).map((r) => ({ ...r, by: "nobody" }));
    const edited = { ...backup, tables: { ...backup.tables, history } };
    const load = (s: typeof backup) => () => Memory.restore(":memory:", options(), s, [], at(310));
    assert.throws(load(edited), /snapshot was changed/);
    const { schema, tables } = edited;
    const body = { schema, project, tables };
    const forged = { ...body, digest: structuredDigest("memory-snapshot/2", body) };
    assert.throws(load(forged), /snapshot is damaged/);
  });

  it("refuses another project", () => {
    const { memory } = filled(["a"]);
    assert.throws(
      () => Memory.restore(":memory:", options({ project: "website" }), memory.snapshot(), [], NOW),
      /another project/,
    );
    const s = source("z");
    const foreign = claim("z", "Elsewhere", [s], { project: "website" });
    assert.throws(
      () =>
        memory.submit(
          { claim: foreign, topic: "t", sources: [s], repair: null, participants: [] },
          at(20),
        ),
      /another project/,
    );
  });
});

it("rolls back a restore if the external witness changes before publication", () => {
  const { memory } = filled(["a"]);
  const snapshot = memory.snapshot();
  const directory = mkdtempSync(join(tmpdir(), "memory-witness-"));
  const path = join(directory, "memory.sqlite");
  let polls = 0;
  try {
    assert.throws(
      () => Memory.restoreTrusted(path, options(), snapshot, [], at(310), () => ++polls === 1),
      /restore authority is unavailable or changed/u,
    );
    const retried = Memory.restoreTrusted(path, options(), snapshot, [], at(310), () => true);
    try {
      assert.deepEqual(ids(retried), []);
    } finally {
      retried.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
