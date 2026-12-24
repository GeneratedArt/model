import { createHash } from "node:crypto";
import { signTest, wilson95 } from "@generatedart/evaluation-protocol";
import type { Grade } from "./grade.ts";
import { type Arm, ARMS, PREREGISTRATION } from "./preregistration.ts";

export interface Assignment {
  participant: string;
  order: number;
  taskId: string;
  arm: Arm;
}

/** Each participant sees each task once. Three participants cover every task under every arm. */
export function assign(taskIds: string[], participants: string[], seed: string): Assignment[] {
  if (new Set(participants).size !== participants.length || participants.length % 3 !== 0) {
    throw new Error("needs distinct participants in groups of three");
  }
  const rank = (...parts: string[]) =>
    createHash("sha256")
      .update(JSON.stringify([seed, ...parts]))
      .digest("hex");
  const sorted = (ids: string[], ...salt: string[]) =>
    [...ids].sort((a, b) => (rank(...salt, a) < rank(...salt, b) ? -1 : 1));
  const base = sorted(taskIds, "arms");
  return participants.flatMap((participant, p) => {
    const arms = new Map(base.map((id, i) => [id, ARMS[(i + p) % 3] ?? "manual"]));
    return sorted(taskIds, "order", participant).map((taskId, order) => ({
      participant,
      order,
      taskId,
      arm: arms.get(taskId) ?? "manual",
    }));
  });
}

export interface Judgement {
  reviewer: string;
  capacity: "reviewer" | "artist";
  blinded: boolean;
  accept: boolean;
  veto: boolean;
  minutes: number | null;
}

export interface Row {
  participant: string;
  arm: Arm;
  grade: Grade;
  judgements: Judgement[];
  activeMs: number | null;
  costMicros: number | null;
}

type Outcome = "accepted" | "rejected" | "disagreed" | "vetoed" | "pending";

/** The set must stay large enough to say anything. The task set for this study has 24. */
const MIN_TASKS = 20;

const isAmount = (value: number | null) =>
  value === null || (Number.isSafeInteger(value) && value >= 0);

/**
 * People decide acceptance. The mechanical grade can only prevent it. `participants` holds everyone
 * in the study, because someone who did the tasks cannot judge them blind.
 */
export function outcome(row: Row, participants: Iterable<string> = []): Outcome {
  const { grade: g, judgements, participant } = row;
  const excluded = new Set([participant, ...participants]);
  if (![row.activeMs, row.costMicros].every(isAmount))
    throw new Error("a measurement is not valid");
  // Minutes may be a fraction.
  if (judgements.some((j) => j.minutes !== null && !(j.minutes >= 0 && j.minutes < Infinity))) {
    throw new Error("a measurement is not valid");
  }
  if (judgements.some((j) => j.capacity === "artist" && j.veto)) return "vetoed";
  if (g.status === "not_run") return "pending";
  if (g.status !== "completed") return "rejected";
  if (row.activeMs === null) return "pending";
  if (row.activeMs > PREREGISTRATION.budget.activeMsPerTask) return "rejected";
  if (g.verdictCorrect !== true || (g.unsupported ?? 1) > 0) return "rejected";
  if ((g.protectedChanged?.length ?? 1) > 0) return "rejected";
  if (g.fix === "differs" || g.fix === "missing") return "rejected";
  if (g.fix === "not_rendered") return "pending";
  const panel = new Map<string, boolean>();
  for (const j of judgements) {
    if (j.capacity !== "reviewer" || !j.blinded || excluded.has(j.reviewer)) continue;
    // A veto from a reviewer is a refusal, and a second vote cannot undo a first refusal.
    panel.set(j.reviewer, j.accept && !j.veto && panel.get(j.reviewer) !== false);
  }
  if (panel.size < 2) return "pending";
  const votes = new Set(panel.values());
  if (votes.size > 1) return "disagreed";
  return votes.has(true) ? "accepted" : "rejected";
}

export interface ArmReport {
  arm: Arm;
  total: number;
  outcomes: Record<Outcome, number>;
  acceptedInterval: { low: number; high: number } | null;
  unsupported: number;
  protectedChanges: number;
  located: { correct: number; of: number };
  /** null when any review time is missing. */
  reviewMinutes: number | null;
  /** null when any cost is missing, or nothing was accepted. Never zero by default. */
  costMicrosPerAccepted: number | null;
}

export interface StudyReport {
  status: "pending" | "complete";
  reasons: string[];
  arms: ArmReport[];
  paired: { onlyImage: number; onlyCode: number; pValue: number } | null;
  recommendation: "none_until_complete" | "owner_reads_each_measure";
}

export function analyse(assignments: Assignment[], rows: Row[]): StudyReport {
  const reasons = new Set<string>();
  const key = (participant: string, taskId: string) => JSON.stringify([participant, taskId]);
  const byKey = new Map<string, Row>();
  const planned = new Map(assignments.map((a) => [key(a.participant, a.taskId), a.arm]));
  for (const r of rows) {
    const k = key(r.participant, r.grade.taskId);
    if (planned.get(k) !== r.arm) throw new Error("a row does not follow the assignment");
    if (byKey.has(k)) throw new Error("two rows for one assignment");
    byKey.set(k, r);
  }
  if (assignments.length === 0) reasons.add("no_participants");
  const people = new Set(assignments.map((a) => a.participant));
  const taskIds = new Set(assignments.map((a) => a.taskId));
  if (taskIds.size < MIN_TASKS) reasons.add("too_few_tasks");
  // Every task under every arm equally often, and every participant on every task once.
  const perArm = new Map<string, number>();
  for (const a of assignments) {
    const k = JSON.stringify([a.taskId, a.arm]);
    perArm.set(k, (perArm.get(k) ?? 0) + 1);
  }
  if (
    planned.size !== assignments.length ||
    planned.size !== people.size * taskIds.size ||
    perArm.size !== taskIds.size * ARMS.length ||
    [...perArm.values()].some((n) => n !== people.size / ARMS.length)
  ) {
    reasons.add("assignment_is_not_balanced");
  }
  if (byKey.size < planned.size) reasons.add("assignments_without_a_result");
  const sum = (values: (number | null)[]) =>
    values.includes(null) ? null : values.reduce<number>((s, v) => s + (v ?? 0), 0);

  const arms = ARMS.map((arm): ArmReport => {
    const plan = assignments.filter((a) => a.arm === arm);
    const mine = plan.map((a) => byKey.get(key(a.participant, a.taskId)));
    const outcomes = { accepted: 0, rejected: 0, disagreed: 0, vetoed: 0, pending: 0 };
    for (const r of mine) outcomes[r === undefined ? "pending" : outcome(r, people)] += 1;
    if (outcomes.pending > 0) reasons.add("human_review_or_results_pending");
    const present = mine.filter((r) => r !== undefined);
    const cost = present.length === plan.length ? sum(present.map((r) => r.costMicros)) : null;
    const withDefect = present.filter((r) => r.grade.located !== null);
    return {
      arm,
      total: plan.length,
      outcomes,
      acceptedInterval: plan.length === 0 ? null : wilson95(outcomes.accepted, plan.length),
      unsupported: present.reduce((s, r) => s + (r.grade.unsupported ?? 0), 0),
      protectedChanges: present.reduce((s, r) => s + (r.grade.protectedChanged?.length ?? 0), 0),
      located: {
        correct: withDefect.filter((r) => r.grade.located).length,
        of: withDefect.length,
      },
      reviewMinutes:
        present.length === plan.length &&
        present.length > 0 &&
        present.every((r) => r.judgements.length > 0)
          ? sum(present.flatMap((r) => r.judgements.map((j) => j.minutes)))
          : null,
      costMicrosPerAccepted:
        cost === null || outcomes.accepted === 0 ? null : cost / outcomes.accepted,
    };
  });

  const groups = people.size / 3;
  if (groups < PREREGISTRATION.minimumReproductions)
    reasons.add("not_reproduced_by_a_second_group");
  let paired: StudyReport["paired"] = null;
  if (reasons.size === 0) {
    const wins = (arm: Arm) => {
      const count = new Map<string, number>();
      for (const a of assignments) {
        if (a.arm !== arm) continue;
        const row = byKey.get(key(a.participant, a.taskId));
        const won = row !== undefined && outcome(row, people) === "accepted" ? 1 : 0;
        count.set(a.taskId, (count.get(a.taskId) ?? 0) + won);
      }
      return count;
    };
    const [image, codeOnly] = [wins("code_and_image"), wins("code_only")];
    let [onlyImage, onlyCode] = [0, 0];
    // One comparison for each task. Repeats of a task are not independent.
    for (const [id, n] of image) {
      const m = codeOnly.get(id) ?? 0;
      if (n > m) onlyImage += 1;
      if (n < m) onlyCode += 1;
    }
    paired = { onlyImage, onlyCode, pValue: signTest(onlyImage, onlyCode) };
  }
  return {
    status: reasons.size === 0 ? "complete" : "pending",
    reasons: [...reasons],
    arms,
    paired,
    recommendation: reasons.size === 0 ? "owner_reads_each_measure" : "none_until_complete",
  };
}

/** What a reviewer sees: the work, without the arm, the participant, the cost or the grade. */
export function blind(rows: Row[], sources: Map<Row, string[] | null>, seed: string) {
  const token = (r: Row) =>
    createHash("sha256")
      .update(JSON.stringify([seed, r.participant, r.grade.taskId]))
      .digest("hex")
      .slice(0, 16);
  return rows
    .map((r) => ({ token: token(r), taskId: r.grade.taskId, source: sources.get(r) ?? null }))
    .sort((a, b) => (a.token < b.token ? -1 : 1));
}
