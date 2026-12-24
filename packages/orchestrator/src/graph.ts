import { OrchestratorError } from "./errors.ts";

/** Checks that every dependency exists and that there is no cycle. Returns a valid order. */
export function topologicalOrder(tasks: ReadonlyMap<string, readonly string[]>): readonly string[] {
  const waiting = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [id, dependencies] of tasks) {
    waiting.set(id, dependencies.length);
    for (const dependency of dependencies) {
      if (!tasks.has(dependency)) {
        throw new OrchestratorError("unknown_dependency", `${id} needs ${dependency}`);
      }
      dependents.set(dependency, [...(dependents.get(dependency) ?? []), id]);
    }
  }
  const order = [...waiting].filter(([, n]) => n === 0).map(([id]) => id);
  for (const id of order) {
    for (const dependent of dependents.get(id) ?? []) {
      const left = (waiting.get(dependent) ?? 0) - 1;
      waiting.set(dependent, left);
      if (left === 0) order.push(dependent);
    }
  }
  if (order.length !== tasks.size) {
    const stuck = [...tasks.keys()].filter((id) => !order.includes(id)).sort();
    throw new OrchestratorError("cycle", stuck.join(", "));
  }
  return order;
}
