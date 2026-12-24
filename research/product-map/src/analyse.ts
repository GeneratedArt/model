import type { Fact, FactKind } from "./extract.ts";

export interface Gap {
  code:
    | "binding_unused"
    | "event_not_indexed"
    | "event_signature_mismatch"
    | "non_inherited_binding"
    | "non_inherited_var"
    | "queue_without_consumer"
    | "registry_unverified";
  subject: string;
  detail: string;
  factIds: string[];
}

/** Workers KV, D1, R2, queues, browser and vars are not inherited by named environments. */
export function findGaps(facts: Fact[]): Gap[] {
  const gaps: Gap[] = [];
  const of = (kind: Fact["kind"]) => facts.filter((f) => f.kind === kind);
  const parts = (fact: Fact) => fact.id.split(":");

  const environments = new Map<string, Set<string>>();
  for (const fact of [...of("route"), ...of("var"), ...of("binding"), ...of("queue")]) {
    const [, worker = "", scope = ""] = parts(fact);
    if (scope !== "default")
      environments.set(worker, (environments.get(worker) ?? new Set()).add(scope));
  }
  for (const [worker, scopes] of environments) {
    for (const scope of [...scopes].sort()) {
      for (const fact of [...of("binding"), ...of("queue"), ...of("var")]) {
        const [kind = "", owner, from, ...name] = parts(fact);
        if (owner !== worker || from !== "default") continue;
        if (facts.some((f) => f.id === [kind, worker, scope, ...name].join(":"))) continue;
        gaps.push({
          code: kind === "var" ? "non_inherited_var" : "non_inherited_binding",
          subject: `${worker}:${scope}:${name.join(":")}`,
          detail: `declared at top level but not for environment ${scope}`,
          factIds: [fact.id],
        });
      }
    }
  }

  const produced = Map.groupBy(
    of("queue").filter((f) => parts(f)[3] === "produces"),
    (f) => parts(f)[4] ?? "",
  );
  for (const [queue, producers] of produced) {
    if (of("queue").some((f) => f.id.endsWith(`:consumes:${queue}`))) continue;
    gaps.push({
      code: "queue_without_consumer",
      subject: queue,
      detail: "messages are produced but no worker in this revision consumes them",
      factIds: producers.map((f) => f.id),
    });
  }

  for (const fact of of("binding")) {
    const [, worker = "", scope, name = ""] = parts(fact);
    if (scope !== "default") continue;
    if (of("binding_use").some((f) => f.id.startsWith(`binding_use:${worker}:${name}:`))) continue;
    gaps.push({
      code: "binding_unused",
      subject: `${worker}:${name}`,
      detail: "configured but never referenced as env.<NAME> in the worker source",
      factIds: [fact.id],
    });
  }

  for (const fact of of("contract_event")) {
    const [, , name = ""] = parts(fact);
    const readers = of("indexed_event").filter((f) => f.id.endsWith(`:${name}`));
    const wrong = readers.find((f) => f.value !== fact.value);
    if (readers.length === 0) {
      gaps.push({
        code: "event_not_indexed",
        subject: fact.id.slice("contract_event:".length),
        detail: "emitted by a contract but not read by the indexer",
        factIds: [fact.id],
      });
    } else if (wrong !== undefined) {
      gaps.push({
        code: "event_signature_mismatch",
        subject: name,
        detail: `contract ${fact.value}, indexer ${wrong.value}`,
        factIds: [fact.id, wrong.id],
      });
    }
  }

  for (const fact of of("deployment_registry")) {
    gaps.push({
      code: "registry_unverified",
      subject: fact.id.slice("deployment_registry:".length),
      detail: fact.value,
      factIds: [fact.id],
    });
  }
  return gaps.sort((a, b) => (`${a.code}:${a.subject}` < `${b.code}:${b.subject}` ? -1 : 1));
}

export interface FactChange {
  id: string;
  change: "added" | "removed" | "changed";
  before: string | null;
  after: string | null;
}

/** Compares declarations. A moved line is not a change; a changed value or name is. */
export function diffFacts(before: Fact[], after: Fact[]): FactChange[] {
  const old = new Map(before.map((f) => [f.id, f]));
  const now = new Map(after.map((f) => [f.id, f]));
  const changes: FactChange[] = [];
  for (const id of [...new Set([...old.keys(), ...now.keys()])].sort()) {
    const a = old.get(id)?.value ?? null;
    const b = now.get(id)?.value ?? null;
    if (a === b) continue;
    changes.push({
      id,
      change: a === null ? "added" : b === null ? "removed" : "changed",
      before: a,
      after: b,
    });
  }
  return changes;
}

export interface NamespaceOverlap {
  kind: FactKind;
  value: string;
  left: string[];
  right: string[];
}

export interface NamespaceComparison {
  /** Both repositories declare the same external name, so the name alone identifies neither. */
  collisions: NamespaceOverlap[];
  /** Bindings that declare the same resource ID. A deploy from either would use one resource. */
  sharedResources: { left: string; right: string }[];
  /** Same event name with a different signature. Logs from one cannot be decoded as the other. */
  incompatibleEvents: { name: string; left: string; right: string }[];
}

/** Compares two repositories without merging them. Neither is evidence about the other. */
export function compareNamespaces(left: Fact[], right: Fact[]): NamespaceComparison {
  const external = (facts: Fact[]): Map<string, Fact[]> =>
    Map.groupBy(
      facts.filter(
        (f) =>
          f.kind === "worker" ||
          f.kind === "route" ||
          (f.kind === "binding" && /^(d1_databases|r2_buckets):/.test(f.value)),
      ),
      (f) => `${f.kind} ${f.value.replace(/ id=[0-9a-f]+$/, "")}`,
    );
  const [a, b] = [external(left), external(right)];
  const collisions: NamespaceOverlap[] = [];
  for (const key of [...a.keys()].sort()) {
    const [mine = [], theirs] = [a.get(key), b.get(key)];
    if (theirs === undefined) continue;
    collisions.push({
      kind: mine[0]?.kind ?? "worker",
      value: key.slice(key.indexOf(" ") + 1),
      left: mine.map((f) => f.id),
      right: theirs.map((f) => f.id),
    });
  }
  const resource = (f: Fact): string | undefined => / id=([0-9a-f]+)$/.exec(f.value)?.[1];
  const sharedResources = left.flatMap((l) =>
    right
      .filter((r) => resource(l) !== undefined && resource(l) === resource(r))
      .map((r) => ({ left: l.id, right: r.id })),
  );
  const events = (facts: Fact[]) =>
    new Map(
      facts
        .filter((f) => f.kind === "contract_event")
        .map((f) => [f.value.slice(0, f.value.indexOf("(")), f.value]),
    );
  const [mine, theirs] = [events(left), events(right)];
  const incompatibleEvents = [...mine]
    .map(([name, signature]) => ({ name, left: signature, right: theirs.get(name) ?? signature }))
    .filter((e) => e.left !== e.right);
  return { collisions, sharedResources, incompatibleEvents };
}
