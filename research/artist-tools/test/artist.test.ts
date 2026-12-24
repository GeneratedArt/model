import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type RecordOf, sealRecord, sha256 } from "@generatedart/contracts";
import {
  analyse,
  type Answer,
  type Arm,
  ARMS,
  assign,
  blind,
  commit,
  CONCEPTS,
  conceptState,
  grade,
  type Judgement,
  KINDS,
  loadTasks,
  outcome,
  parseTasks,
  proposalDigest,
  participantView,
  renderTrusted,
  type Row,
  type Submission,
  TaskSetKind,
  type Task,
} from "../src/index.ts";

/** Public examples made for these tests. None of them is in the study. */
const example = (answer: Partial<Answer>, change: Partial<Task> = {}) => {
  const key: Answer = {
    taskId: "example",
    salt: "0".repeat(64),
    canary: `canary-${"0".repeat(32)}`,
    verdict: "defect",
    cause: "wrong_geometry",
    lines: [2],
    fixed: [
      "function pixel(x) {",
      "  const v = x < 24 ? 0 : 255;",
      "  return [v, v, v, 255];",
      "}",
    ],
    ...answer,
  };
  const task: Task = {
    id: "example",
    kind: "rendering",
    language: "pixel",
    brief: "Black fills the left half and white the right.",
    source: [
      "function pixel(x) {",
      "  const v = x < 20 ? 0 : 255;",
      "  return [v, v, v, 255];",
      "}",
    ],
    protectedLines: [3],
    framesMs: [0],
    answerCommitment: commit(key),
    ...change,
  };
  return { key, task };
};
const hand = (change: Partial<Submission> = {}): Submission => ({
  taskId: "example",
  status: "completed",
  verdict: "defect",
  claims: [{ line: 2, cause: "wrong_geometry" }],
  source: example({}).key.fixed,
  ...change,
});

describe("task set", () => {
  const { tasks } = loadTasks();
  it("has at least 20 tasks across every kind, with frames that render", () => {
    assert.ok(tasks.length >= 20);
    assert.deepEqual([...new Set(tasks.map((t) => t.kind))].sort(), [...KINDS].sort());
    for (const t of tasks) {
      const frames = participantView(t, "manual").frames;
      assert.equal(frames?.length, t.framesMs.length, t.id);
      assert.equal(t.language === "text", t.framesMs.length === 0, t.id);
    }
  });
  it("refuses a set frozen under another study plan", () => {
    const { digest, ...draft } = loadTasks();
    const other = TaskSetKind.seal({ ...draft, preregistrationDigest: sha256("other plan") });
    assert.notEqual(other.digest, digest);
    assert.throws(() => parseTasks(other), /plan changed/);
  });
  it("gives each arm only its own material, and no hint", () => {
    const [t] = tasks;
    assert.ok(t);
    assert.equal(participantView(t, "code_only").frames, null);
    for (const arm of ARMS) {
      const text = JSON.stringify(participantView(t, arm));
      assert.ok(!text.includes(t.answerCommitment));
      assert.ok(!Object.hasOwn(participantView(t, arm), "kind"));
    }
  });
});

describe("grading", () => {
  const { key, task } = example({});
  it("accepts any source that renders the same", () => {
    const other = ["function pixel(x) {", "  const v = x > 23 ? 255 : 0;", ...task.source.slice(2)];
    const g = grade(task, key, hand({ source: other }), renderTrusted);
    assert.equal(g.fix, "matches");
    assert.equal(g.located, true);
    assert.equal(g.causeCorrect, true);
    assert.equal(g.unsupported, 0);
  });
  it("counts wrong claims beside a right one", () => {
    const claims = [...hand().claims, { line: 3, cause: "wrong_color" as const }];
    assert.equal(grade(task, key, hand({ claims }), renderTrusted).unsupported, 1);
  });
  it("reports protected lines, wrong fixes and missing renderers", () => {
    const source = [...(key.fixed ?? [])];
    source[2] = "  return [v, 0, v, 255];";
    const g = grade(task, key, hand({ source }), renderTrusted);
    assert.deepEqual(g.protectedChanged, [3]);
    assert.equal(g.fix, "differs");
    assert.equal(grade(task, key, hand({ source: task.source }), renderTrusted).fix, "missing");
    assert.equal(grade(task, key, hand(), null).fix, "not_rendered");
    assert.equal(grade({ ...task, framesMs: [] }, key, hand(), renderTrusted).fix, "not_rendered");
    const endless = ["function pixel() { throw new Error('x') }", task.source[2] ?? ""];
    assert.equal(grade(task, key, hand({ source: endless }), renderTrusted).fix, "differs");
  });
  it("treats intended variation and ambiguity as answers, not defects", () => {
    for (const verdict of ["no_defect", "ask_the_artist"] as const) {
      const quiet = example({ verdict, cause: null, lines: [], fixed: null });
      const right = hand({ verdict, claims: [], source: null });
      const g = grade(quiet.task, quiet.key, right, renderTrusted);
      assert.equal(g.verdictCorrect, true);
      assert.equal(g.fix, "not_needed");
      const smoothed = grade(quiet.task, quiet.key, hand(), renderTrusted);
      assert.equal(smoothed.verdictCorrect, false);
      assert.equal(smoothed.unsupported, 1);
      assert.equal(smoothed.fix, "differs");
    }
  });
  it("refuses a key that is not the committed one, and keeps unfinished work ungraded", () => {
    assert.throws(() => grade(task, { ...key, lines: [3] }, hand(), null), /commitment/);
    const g = grade(task, key, hand({ status: "timeout", verdict: null }), null);
    assert.equal(g.verdictCorrect, null);
    assert.equal(g.unsupported, null);
  });
});

const ids = Array.from({ length: 24 }, (_, i) => `t${i}`);
const people = (n: number) => Array.from({ length: n }, (_, i) => `person-${i}`);

describe("assignment", () => {
  const plan = assign(ids, people(3), "seed");
  it("balances arms and never shows a task twice", () => {
    for (const p of people(3)) {
      const mine = plan.filter((a) => a.participant === p);
      assert.equal(new Set(mine.map((a) => a.taskId)).size, 24);
      for (const arm of ARMS) assert.equal(mine.filter((a) => a.arm === arm).length, 8);
    }
    for (const id of ids) {
      assert.equal(new Set(plan.filter((a) => a.taskId === id).map((a) => a.arm)).size, 3);
    }
    assert.deepEqual(assign(ids, people(3), "seed"), plan);
    assert.throws(() => assign(ids, people(2), "seed"));
  });
});

const vote = (reviewer: string, accept = true, change: Partial<Judgement> = {}): Judgement => ({
  reviewer,
  capacity: "reviewer",
  blinded: true,
  accept,
  veto: false,
  minutes: 2,
  ...change,
});
const row = (change: Partial<Row> = {}): Row => {
  const { key, task } = example({});
  return {
    participant: "person-0",
    arm: "manual",
    grade: grade(task, key, hand(), renderTrusted),
    judgements: [vote("a"), vote("b")],
    activeMs: 1000,
    costMicros: 100,
    ...change,
  };
};

describe("acceptance", () => {
  it("needs two blinded reviewers other than the participant", () => {
    assert.equal(outcome(row()), "accepted");
    assert.equal(outcome(row({ judgements: [] })), "pending");
    assert.equal(outcome(row({ judgements: [vote("a"), vote("a")] })), "pending");
    assert.equal(outcome(row({ judgements: [vote("a"), vote("person-0")] })), "pending");
    const open = vote("b", true, { blinded: false });
    assert.equal(outcome(row({ judgements: [vote("a"), open] })), "pending");
    assert.equal(outcome(row({ judgements: [vote("a"), vote("b", false)] })), "disagreed");
  });
  it("lets a veto stand and lets no vote rescue a wrong conclusion", () => {
    const veto = vote("artist", false, { capacity: "artist", veto: true });
    assert.equal(outcome(row({ judgements: [vote("a"), vote("b"), veto] })), "vetoed");
    const { grade: good } = row();
    assert.equal(outcome(row({ grade: { ...good, unsupported: 1 } })), "rejected");
    assert.equal(outcome(row({ grade: { ...good, protectedChanged: [3] } })), "rejected");
    for (const [fix, expected] of [
      ["differs", "rejected"],
      ["missing", "rejected"],
      ["not_rendered", "pending"],
      ["needs_people", "accepted"],
    ] as const) {
      assert.equal(outcome(row({ grade: { ...good, fix } })), expected, fix);
    }
    assert.equal(outcome(row({ grade: { ...good, verdictCorrect: false } })), "rejected");
    assert.equal(outcome(row({ grade: { ...good, status: "timeout" } })), "rejected");
    assert.equal(outcome(row({ grade: { ...good, status: "not_run" } })), "pending");
    assert.equal(outcome(row({ activeMs: 900_001 })), "rejected");
    assert.equal(outcome(row({ activeMs: null })), "pending");
  });
});

describe("judges and measurements", () => {
  it("counts a reviewer's veto as a refusal and keeps a first refusal", () => {
    const veto = vote("b", true, { veto: true });
    assert.equal(outcome(row({ judgements: [vote("a"), veto] })), "disagreed");
    const again = [vote("a"), vote("b", false), vote("b", true)];
    assert.equal(outcome(row({ judgements: again })), "disagreed");
  });
  it("does not let participants judge one another", () => {
    const peers = row({ judgements: [vote("a"), vote("person-1")] });
    assert.equal(outcome(peers, ["person-0", "person-1"]), "pending");
  });
  it("refuses a measurement that is not a number", () => {
    for (const bad of [
      { activeMs: NaN },
      { costMicros: -1 },
      { judgements: [vote("a", true, { minutes: NaN }), vote("b")] },
    ]) {
      assert.throws(() => outcome(row(bad)), /not valid/);
    }
  });
});

describe("analysis", () => {
  const plan = assign(ids, people(6), "seed");
  const rows = (change: (r: Row, i: number) => void = () => undefined) =>
    plan.map((a, i) => {
      const r = row({ participant: a.participant, arm: a.arm });
      r.grade = { ...r.grade, taskId: a.taskId };
      change(r, i);
      return r;
    });
  const failArm = (arm: Arm) => (r: Row) => {
    if (r.arm === arm) r.judgements = [vote("a", false), vote("b", false)];
  };

  it("is pending with no participants, which is where the study stands", () => {
    const report = analyse([], []);
    assert.equal(report.status, "pending");
    assert.equal(report.paired, null);
    assert.equal(report.recommendation, "none_until_complete");
    assert.ok(report.arms.every((a) => a.costMicrosPerAccepted === null));
  });
  it("pairs by task and keeps each measure apart", () => {
    const report = analyse(plan, rows(failArm("code_only")));
    assert.equal(report.status, "complete", report.reasons.join());
    assert.deepEqual([report.paired?.onlyImage, report.paired?.onlyCode], [24, 0]);
    const codeOnly = report.arms.find((a) => a.arm === "code_only");
    assert.equal(codeOnly?.outcomes.rejected, 48);
    // Nothing was accepted, so there is no cost per accepted result.
    assert.equal(codeOnly.costMicrosPerAccepted, null);
    const image = report.arms.find((a) => a.arm === "code_and_image");
    assert.equal(image?.costMicrosPerAccepted, 100);
    assert.ok(!JSON.stringify(report).includes("score"));
  });
  it("counts missing work, unknown cost and an unreproduced run", () => {
    const missing = analyse(plan, rows().slice(1));
    assert.equal(missing.status, "pending");
    assert.ok(missing.reasons.includes("assignments_without_a_result"));
    const unknown = analyse(
      plan,
      rows((r, i) => {
        if (i === 0) r.costMicros = null;
      }),
    );
    assert.equal(unknown.arms.filter((a) => a.costMicrosPerAccepted === null).length, 1);
    const once = assign(ids, people(3), "seed");
    const own = rows().filter((r) => once.some((a) => a.participant === r.participant));
    assert.ok(analyse(once, own).reasons.includes("not_reproduced_by_a_second_group"));
  });
  it("does not complete with too few tasks, a lopsided plan or unmeasured review time", () => {
    const small = assign(ids.slice(0, 3), people(6), "seed");
    const kept = rows().filter((r) => ["t0", "t1", "t2"].includes(r.grade.taskId));
    const few = small.map((a, i) => ({
      ...(kept[i] ?? row()),
      participant: a.participant,
      arm: a.arm,
    }));
    few.forEach((r, i) => (r.grade = { ...r.grade, taskId: small[i]?.taskId ?? "" }));
    assert.deepEqual(analyse(small, few).reasons, ["too_few_tasks"]);
    const lopsided = plan.map((a) => ({ ...a, arm: "manual" as const }));
    const same = rows().map((r) => ({ ...r, arm: "manual" as const }));
    assert.ok(analyse(lopsided, same).reasons.includes("assignment_is_not_balanced"));
    const unread = analyse(
      plan,
      rows((r) => {
        r.judgements = [];
      }),
    );
    assert.ok(unread.arms.every((a) => a.reviewMinutes === null));
  });
  it("refuses rows that leave the plan or repeat", () => {
    const all = rows();
    const [first] = all;
    assert.ok(first);
    const other = ARMS.find((a) => a !== first.arm) ?? "manual";
    assert.throws(() => analyse(plan, [{ ...first, arm: other }]), /assignment/);
    assert.throws(() => analyse(plan, [first, first]), /two rows/);
  });
  it("hides who and how from reviewers", () => {
    const all = rows();
    const seen = blind(all, new Map(all.map((r) => [r, ["source"]])), "secret");
    assert.equal(new Set(seen.map((s) => s.token)).size, all.length);
    assert.deepEqual(Object.keys(seen[0] ?? {}), ["token", "taskId", "source"]);
    assert.ok(!/person-|code_only|manual/.test(JSON.stringify(seen)));
  });
});

describe("external concepts", () => {
  type Decision = RecordOf<"Decision">;
  const proposal = {
    concept: "curation" as const,
    documentDigest: sha256("proposal"),
    authoredBy: "writer-1",
  };
  const decide = (change: Partial<Omit<Decision, "digest">> = {}) =>
    sealRecord<"Decision">({
      schema: "Decision",
      schemaVersion: 1,
      id: "dec_concept",
      project: "synthetic",
      classification: "public",
      policyVersion: "artist-tools-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      provenance: {
        producer: "owner-1",
        method: "human",
        evidenceClass: "synthetic",
        derivedFrom: [],
      },
      subject: null,
      kind: "review",
      verdict: "approve",
      target: { digest: proposalDigest(proposal), authoredBy: "writer-1" },
      decidedBy: { id: "owner-1", role: "owner" },
      reasons: ["pilot_only"],
      evidence: [{ id: "rcp_study", digest: sha256("study") }],
      expiresAt: "2026-12-01T00:00:00.000Z",
      ...change,
    });
  const now = new Date("2026-02-01T00:00:00.000Z");
  const state = (d: Decision | null) => conceptState("curation", proposal, d, now);

  it("are off by default, each on its own", () => {
    for (const c of CONCEPTS) assert.equal(conceptState(c, null, null, now).state, "not_offered");
    assert.equal(state(decide()).state, "may_be_piloted");
    assert.equal(state(null).reason, "no_separate_decision");
    const verifier = { id: "verifier-1", role: "verifier" as const };
    assert.equal(state(decide({ decidedBy: verifier })).reason, "not_approved_by_owner");
    const other = { digest: sha256("other"), authoredBy: "writer-1" };
    assert.equal(state(decide({ target: other })).reason, "decision_is_for_another_proposal");
    // An owner's own proposal: the contract refuses the honest decision, and this the relabelled one.
    const own = { ...proposal, authoredBy: "owner-1" };
    const target = { digest: proposalDigest(own), authoredBy: "writer-1" };
    const relabelled = conceptState("curation", own, decide({ target }), now);
    assert.equal(relabelled.reason, "decision_names_another_author");
    assert.throws(() => decide({ target: { ...target, authoredBy: "owner-1" } }));
    for (const method of ["model", "deterministic"] as const) {
      const provenance = { ...decide().provenance, method };
      assert.equal(state(decide({ provenance })).reason, "not_decided_by_a_person");
    }
    for (const kind of ["promotion", "admission"] as const) {
      assert.equal(state(decide({ kind })).reason, "not_approved_by_owner");
    }
    const later = decide({ createdAt: "2026-03-01T00:00:00.000Z" });
    assert.equal(state(later).reason, "decision_from_the_future");
    // One approval serves one concept, whatever proposal is shown beside it.
    for (const c of CONCEPTS.filter((x) => x !== "curation")) {
      assert.equal(
        conceptState(c, proposal, decide(), now).reason,
        "proposal_is_for_another_concept",
      );
      const relabelled = { ...proposal, concept: c };
      assert.equal(
        conceptState(c, relabelled, decide(), now).reason,
        "decision_is_for_another_proposal",
      );
    }
    assert.equal(state(decide({ expiresAt: null })).reason, "no_current_end_date");
  });
});
