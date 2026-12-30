import { inspectProgram, programDigest, type VisualProgram } from "./program.ts";

export interface Change {
  readonly control: string;
  readonly from: number;
  readonly to: number;
}
export interface Edit {
  readonly base: string;
  readonly changes: readonly Change[];
}

export function applyEdit(input: VisualProgram, edit: Edit) {
  const { program } = inspectProgram(input);
  if (programDigest(program) !== edit.base) throw new Error("stale_edit");
  if (edit.changes.length < 1 || edit.changes.length > program.controls.length)
    throw new Error("invalid_edit");
  const changes = new Map(edit.changes.map((change) => [change.control, change]));
  if (changes.size !== edit.changes.length) throw new Error("duplicate_edit");
  const controls = program.controls.map((control) => {
    const change = changes.get(control.name);
    if (!change) return control;
    changes.delete(control.name);
    if (change.from !== control.value || change.from === change.to)
      throw new Error("stale_or_empty_edit");
    if (control.locked) throw new Error("artist_control_locked");
    return { ...control, value: change.to };
  });
  if (changes.size > 0) throw new Error("unknown_control");
  const updated = inspectProgram({ ...program, controls }).program;
  const digest = programDigest(updated);
  const names = new Set(edit.changes.map(({ control }) => control));
  const affected = new Set<string>();
  for (const node of program.nodes) {
    if (
      node.inputs.some((inputId) => affected.has(inputId)) ||
      node.args.some((arg) => typeof arg !== "number" && names.has(arg.control))
    )
      affected.add(node.id);
  }
  return {
    program: updated,
    digest,
    affected: [...affected],
    inverse: {
      base: digest,
      changes: edit.changes.map(({ control, from, to }) => ({ control, from: to, to: from })),
    },
  };
}

export function diffControls(before: VisualProgram, after: VisualProgram): Edit {
  const baseline = programDigest(before);
  const desired = programDigest(after);
  if (baseline === desired) return { base: baseline, changes: [] };
  const wanted = new Map(after.controls.map(({ name, value }) => [name, value]));
  const changes = before.controls.flatMap(({ name, value }) => {
    const to = wanted.get(name);
    return to === undefined || value === to ? [] : [{ control: name, from: value, to }];
  });
  if (changes.length === 0 || applyEdit(before, { base: baseline, changes }).digest !== desired) {
    throw new Error("structural_difference");
  }
  return { base: baseline, changes };
}
