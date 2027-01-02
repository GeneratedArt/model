import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  approveBrief,
  briefDiff,
  type Field,
  type Feature,
  validValue,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import {
  alternatives,
  requireSelection,
  selectDirection,
  type Selection,
} from "../../../research/art-direction/src/direction.ts";

interface Region {
  readonly id: string;
  readonly generated: string;
  readonly current: string;
  readonly controls: readonly Field[];
}

interface Snapshot {
  readonly selection: Selection;
  readonly seed: number;
  readonly regions: readonly Region[];
}

interface Commit {
  readonly id: number;
  readonly state: Snapshot;
  readonly parents: readonly Commit[];
}

interface Branch {
  head: Commit;
  future: Commit[];
}

export interface View {
  readonly epoch: number;
  readonly branch: string;
  readonly revision: number;
}

interface Proposal {
  readonly view: View;
  readonly selection: Selection;
  readonly changed: ReturnType<typeof briefDiff>;
  readonly impact: "motion" | "composition";
  readonly addedCostMs: null;
}

interface PreviewAttempt {
  readonly view: View;
  readonly id: number;
}

function overlay(selection: Selection, changes: readonly Feature[]): Selection {
  const prior = selection.approved.brief;
  const features = new Map(prior.features.map((feature) => [feature.field, feature]));
  for (const change of changes) features.set(change.field, change);
  const updated = { ...prior, revision: prior.revision + 1, features: [...features.values()] };
  const approved = approveBrief(updated, updated.revision);
  const { structure } = selection.direction;
  const original = alternatives(approved).directions.find(
    (option) => option.structure.id === structure.id,
  );
  const donor =
    original?.structure.hierarchy === structure.hierarchy
      ? undefined
      : alternatives(approved).directions.find(
          (option) => option.structure.hierarchy === structure.hierarchy,
        )?.structure.id;
  return selectDirection(approved, structure.id, donor);
}

function equal(a: unknown, b: unknown): boolean {
  return (
    structuredDigest("art-dialogue/v1/state", a ?? null) ===
    structuredDigest("art-dialogue/v1/state", b ?? null)
  );
}

function ancestors(commit: Commit): Map<number, Commit> {
  const visited = new Map<number, Commit>();
  const pending = [commit];
  for (const item of pending) {
    if (visited.has(item.id)) continue;
    visited.set(item.id, item);
    pending.push(...item.parents);
  }
  return visited;
}

function commonAncestor(left: Commit, right: Commit): Commit {
  const theirs = ancestors(right);
  const shared = [...ancestors(left).values()]
    .filter(({ id }) => theirs.has(id))
    .sort((a, b) => b.id - a.id);
  if (!shared[0]) throw new Error("no_common_ancestor");
  return shared[0];
}

/** In-memory conversation state. Audio, dictated code and background execution are outside this model. */
export class ArtDialogue {
  readonly #branches = new Map<string, Branch>();
  #name = "main";
  #epoch = 0;
  #sequence = 0;
  #draft: Proposal | null = null;
  #pending: { attempt: PreviewAttempt; cancel: () => void } | null = null;
  #preview: string | null = null;

  constructor(selection: Selection, seed: number, regions: readonly Region[] = []) {
    if (
      !Number.isSafeInteger(seed) ||
      seed < 0 ||
      new Set(regions.map(({ id }) => id)).size !== regions.length
    )
      throw new Error("invalid_dialogue");
    this.#branches.set("main", {
      head: {
        id: 0,
        state: { selection: requireSelection(selection), seed, regions: structuredClone(regions) },
        parents: [],
      },
      future: [],
    });
  }

  #branch(): Branch {
    const branch = this.#branches.get(this.#name);
    if (!branch) throw new Error("unknown_branch");
    return branch;
  }

  view(): View {
    return { epoch: this.#epoch, branch: this.#name, revision: this.#branch().head.id };
  }

  get snapshot(): Snapshot {
    return structuredClone(this.#branch().head.state);
  }

  get preview(): string | null {
    return this.#preview;
  }

  /** Content-free local revision history. Transcripts and source bytes never enter the branch graph. */
  history() {
    const revisions = new Map<number, Commit>();
    const branchId = (name: string) => structuredDigest("art-dialogue/v1/branch", name);
    for (const branch of this.#branches.values()) {
      for (const cursor of [branch.head, ...branch.future]) {
        for (const [id, commit] of ancestors(cursor)) revisions.set(id, commit);
      }
    }
    return {
      version: 1 as const,
      active: { ...this.view(), branch: branchId(this.#name) },
      branches: [...this.#branches].map(([name, { head, future }]) => ({
        id: branchId(name),
        head: head.id,
        redo: future.map(({ id }) => id),
      })),
      revisions: [...revisions.values()]
        .sort((a, b) => a.id - b.id)
        .map(({ id, state, parents }) => ({
          id,
          parents: parents.map((parent) => parent.id),
          selection: state.selection.digest,
          seed: state.seed,
          sourceRegions: state.regions.map(({ id, generated, current }) => ({
            id,
            generated,
            current,
          })),
        })),
    };
  }

  #check(view: View): void {
    const now = this.view();
    if (view.epoch !== now.epoch || view.branch !== now.branch || view.revision !== now.revision) {
      throw new Error("stale_view");
    }
  }

  #invalidate(): void {
    this.#epoch++;
    this.#draft = null;
    this.#preview = null;
    const pending = this.#pending;
    this.#pending = null;
    try {
      pending?.cancel();
    } catch {
      /* The cancelled attempt remains invalid. */
    }
  }

  #write(state: Snapshot): void {
    const branch = this.#branch();
    const parents = [branch.head];
    branch.head = { id: ++this.#sequence, state, parents };
    branch.future = [];
    this.#invalidate();
  }

  /** Restore a reviewed ancestor as a new revision. History and newer previews remain attributable. */
  restore(revision: number, view: View): void {
    this.#check(view);
    const branch = this.#branch();
    const target = ancestors(branch.head).get(revision);
    if (!target || target === branch.head) throw new Error("invalid_restore_point");
    if (
      branch.head.state.regions.some(
        ({ id, current, generated }) =>
          current !== generated &&
          target.state.regions.find((region) => region.id === id)?.current !== current,
      )
    )
      throw new Error("manual_code_conflict");
    this.#write(structuredClone(target.state));
  }

  fork(name: string, view: View): void {
    this.#check(view);
    if (!/^[a-z][a-z0-9-]{0,31}$/u.test(name) || this.#branches.has(name))
      throw new Error("invalid_branch");
    this.#branches.set(name, { head: this.#branch().head, future: [] });
    this.selectBranch(name);
  }

  selectBranch(name: string): void {
    if (!this.#branches.has(name)) throw new Error("unknown_branch");
    this.#name = name;
    this.#invalidate();
  }

  choose(reference: "first" | "second" | "third" | "left one", visible: View): void {
    this.#check(visible);
    const state = this.#branch().head.state;
    const index = { first: 0, second: 1, third: 2, "left one": 0 }[reference];
    const proposed = alternatives(state.selection.approved).directions[index];
    if (!proposed) throw new Error("ambiguous_selection");
    this.#write({
      ...state,
      selection: selectDirection(state.selection.approved, proposed.structure.id),
    });
  }

  propose(text: string, view: View): Proposal {
    this.#check(view);
    const command = text.trim().toLowerCase().replace(/\.$/u, "");
    const current = this.#branch().head.state;
    const { selection } = current;
    const map = new Map(
      selection.approved.brief.features.map((feature) => [feature.field, feature]),
    );
    const pieces = command.split(/\s*[,;]\s*|\s+and\s+/u);
    const updates = new Map<Field, Feature>();
    const set = (field: Field, value: Feature["value"]) => {
      if (!validValue(field, value)) throw new Error("invalid_edit");
      if (updates.has(field)) throw new Error("ambiguous_edit");
      if (
        current.regions.some(
          (region) => region.current !== region.generated && region.controls.includes(field),
        )
      ) {
        throw new Error("manual_code_conflict");
      }
      updates.set(field, {
        field,
        value,
        origin: "corrected",
        sourceSpan: null,
        confidence: "reviewed",
      });
    };
    for (const piece of pieces) {
      if (/^(?:keep the cent(?:re|er)(?: fixed)?)$/u.test(piece)) {
        if (map.get("centreFixed")?.value === false) throw new Error("contradictory_lock");
        if (map.get("centreFixed")?.value !== true) set("centreFixed", true);
      } else if (
        piece === "slow the outer layers" ||
        piece === "slow the outer rings" ||
        piece === "make it twice as slow but still six seconds"
      ) {
        const old = map.get("outerSpeed")?.value;
        if (piece.includes("six seconds") && map.get("durationMs")?.value !== 6000)
          throw new Error("timing_needs_review");
        set("outerSpeed", Math.floor((typeof old === "number" ? old : 100) / 2));
      } else if (piece === "use no red") {
        const colours = map.get("excludedColours")?.value;
        const excluded = Array.isArray(colours) ? (colours as string[]) : [];
        if (!excluded.includes("red")) set("excludedColours", [...excluded, "red"]);
      } else {
        throw new Error("ambiguous_edit");
      }
    }
    const next = overlay(selection, [...updates.values()]);
    const changed = briefDiff(selection.approved.brief, next.approved.brief);
    if (changed.length === 0) throw new Error("no_change");
    const proposal = {
      view,
      selection: next,
      changed,
      impact: changed.every(({ field }) => field === "outerSpeed")
        ? ("motion" as const)
        : ("composition" as const),
      addedCostMs: null,
    };
    this.#draft = structuredClone(proposal);
    return proposal;
  }

  accept(proposal: Proposal): void {
    this.#check(proposal.view);
    if (this.#draft === null || !equal(proposal, this.#draft))
      throw new Error("unreviewed_proposal");
    this.#write({ ...this.#branch().head.state, selection: this.#draft.selection });
  }

  compare(name: string) {
    const target = this.#branches.get(name);
    if (!target) throw new Error("unknown_branch");
    return briefDiff(
      this.#branch().head.state.selection.approved.brief,
      target.head.state.selection.approved.brief,
    );
  }

  merge(name: string, selected: readonly Field[], view: View) {
    this.#check(view);
    if (name === this.#name) throw new Error("same_branch");
    const ours = this.#branch().head;
    const theirs = this.#branches.get(name)?.head;
    if (!theirs) throw new Error("unknown_branch");
    const base = commonAncestor(ours, theirs);
    const source = (commit: Commit) =>
      new Map(
        commit.state.selection.approved.brief.features.map((feature) => [feature.field, feature]),
      );
    const a = source(base),
      b = source(ours),
      c = source(theirs);
    const changes: Feature[] = [];
    const conflicts: { field: Field; reason: "overlap" | "manual_code" | "locked" }[] = [];
    for (const field of new Set(selected)) {
      const was = a.get(field),
        current = b.get(field),
        incoming = c.get(field);
      if (!incoming || equal(incoming.value, was?.value) || equal(incoming.value, current?.value))
        continue;
      const manual = [...ours.state.regions, ...theirs.state.regions].some(
        (region) => region.controls.includes(field) && region.current !== region.generated,
      );
      if (manual) conflicts.push({ field, reason: "manual_code" });
      else if (!equal(current?.value, was?.value)) conflicts.push({ field, reason: "overlap" });
      else if (
        (current?.origin === "explicit" || current?.origin === "corrected") &&
        field !== "outerSpeed"
      ) {
        conflicts.push({ field, reason: "locked" });
      } else changes.push({ ...incoming, sourceSpan: null, origin: "corrected" });
    }
    if (conflicts.length > 0) return { status: "conflict" as const, conflicts };
    if (changes.length === 0) return { status: "unchanged" as const };
    const selection = overlay(ours.state.selection, changes);
    this.#write({ ...ours.state, selection });
    return { status: "merged" as const, changed: changes.map(({ field }) => field) };
  }

  manualCode(id: string, newDigest: string, view: View): void {
    this.#check(view);
    const state = this.#branch().head.state;
    if (
      newDigest.length !== 71 ||
      !/^sha256:[a-f0-9]{64}$/u.test(newDigest) ||
      !state.regions.some((region) => region.id === id)
    )
      throw new Error("unknown_code_region");
    this.#write({
      ...state,
      regions: state.regions.map((region) =>
        region.id === id ? { ...region, current: newDigest } : region,
      ),
    });
  }

  undo(view: View): boolean {
    this.#check(view);
    const branch = this.#branch();
    const parent = branch.head.parents[0];
    if (!parent) return false;
    branch.future.push(branch.head);
    branch.head = parent;
    this.#invalidate();
    return true;
  }

  redo(view: View): boolean {
    this.#check(view);
    const branch = this.#branch();
    const next = branch.future.pop();
    if (!next) return false;
    branch.head = next;
    this.#invalidate();
    return true;
  }

  beginPreview(view: View, cancel: () => void): PreviewAttempt {
    this.#check(view);
    const old = this.#pending;
    const attempt = Object.freeze({ view: Object.freeze({ ...view }), id: ++this.#sequence });
    this.#pending = { attempt, cancel };
    this.#preview = null;
    try {
      old?.cancel();
    } catch {
      /* A replaced attempt cannot become current. */
    }
    return attempt;
  }

  finishPreview(attempt: PreviewAttempt, artifact: string): boolean {
    if (this.#pending?.attempt !== attempt) return false;
    this.#check(attempt.view);
    this.#pending = null;
    this.#preview = artifact;
    return true;
  }

  cancelPreview(attempt: PreviewAttempt): void {
    if (this.#pending?.attempt !== attempt) return;
    const { cancel } = this.#pending;
    this.#pending = null;
    try {
      cancel();
    } catch {
      /* The cancelled attempt remains invalid. */
    }
  }

  forget(): void {
    this.#branches.clear();
    this.#invalidate();
  }
}
