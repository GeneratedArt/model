import { digestOf } from "@generatedart/security-policy";
import { Reject } from "./reject.ts";
import type { Redacted, Redactor } from "./redact.ts";
import { parseStrictJson } from "./strict-json.ts";

/**
 * `missing` is never produced here. It is assigned when an expected assertion
 * has no observation. `advisory` results never count for or against a gate.
 */
export type Outcome = "pass" | "fail" | "skip" | "incomplete" | "missing" | "advisory";

export interface Assertion {
  id: string;
  name: Redacted;
  outcome: Outcome;
}
export interface ParsedReport {
  assertions: Assertion[];
  complete: boolean;
}

/** Stable across runs: framework and logical path, no numbers or timings. */
export function assertionId(framework: string, path: readonly string[]): string {
  return digestOf([framework, ...path]);
}

const MAX_ASSERTIONS = 20_000;
const MAX_NAME = 8_192;

class Collector {
  readonly assertions: Assertion[] = [];
  readonly #ids = new Set<string>();
  readonly #framework: string;
  readonly #redact: Redactor;
  constructor(framework: string, redact: Redactor) {
    this.#framework = framework;
    this.#redact = redact;
  }
  add(path: readonly string[], outcome: Outcome): void {
    // The id covers redacted text only, so it cannot be used to test guesses.
    const clean = path.map((p) => {
      if (p.length > MAX_NAME) throw new Reject("PARSE", "name too long");
      return this.#redact.text(p, 300);
    });
    const id = assertionId(this.#framework, clean);
    if (this.#ids.has(id)) throw new Reject("DUPLICATE_ASSERTION");
    if (this.assertions.length >= MAX_ASSERTIONS) throw new Reject("PARSE", "too many assertions");
    this.#ids.add(id);
    this.assertions.push({ id, name: this.#redact.text(clean.join(" > "), 500), outcome });
  }
}

/** TAP 13/14 with four-space subtests, as printed by `node --test`. */
export function parseTap(text: string, member: string, redact: Redactor): ParsedReport {
  const out = new Collector("tap", redact);
  interface Level {
    plan: number | null;
    seen: number;
    failed: boolean;
    names: [string, Outcome][];
  }
  const fresh = (): Level => ({ plan: null, seen: 0, failed: false, names: [] });
  const levels: Level[] = [fresh()];
  const lines = text.split(/\r?\n/);
  if (!/^TAP version 1[34]$/.test(lines[0] ?? "")) throw new Reject("PARSE", "TAP header");
  // Subtest results print before their parent, so names are joined afterwards.
  interface Node {
    name: string;
    outcome: Outcome;
    children: Node[];
  }
  const pending: Node[][] = [[]];
  let complete = true;
  let yaml: number | null = null;
  let last: Node | null = null;
  for (const line of lines.slice(1)) {
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (yaml !== null) {
      if (body === "..." && indent === yaml) yaml = null;
      // Node reports a suite without tests as a pass. Nothing ran in it.
      else if (body === "type: 'suite'" && indent === yaml && last?.children.length === 0)
        if (last.outcome === "pass") last.outcome = "skip";
      continue;
    }
    if (body === "---") {
      yaml = indent;
      continue;
    }
    if (body.startsWith("Bail out!")) {
      complete = false;
      break;
    }
    const plan = /^1\.\.(\d{1,6})(?:\s+#.*)?$/.exec(body);
    const result = /^(not )?ok\b(?:\s+(\d{1,7}))?(?:\s+-)?\s*(.*)$/.exec(body);
    if (!plan && !result) continue;
    if (indent % 4 !== 0) throw new Reject("PARSE", "TAP indentation");
    const depth = indent / 4;
    // The innermost result comes first, so a line may be several levels deeper than the last.
    if (depth > 16) throw new Reject("PARSE", "TAP nesting");
    while (levels.length <= depth) {
      levels.push(fresh());
      pending.push([]);
    }
    const level = levels[depth];
    const siblings = pending[depth];
    if (!level || !siblings) throw new Reject("PARSE", "TAP nesting");
    if (plan) {
      if (level.plan !== null) throw new Reject("PARSE", "second plan");
      level.plan = Number(plan[1]);
      continue;
    }
    if (!result) continue;
    level.seen++;
    if (result[2] !== undefined && Number(result[2]) !== level.seen)
      throw new Reject("PARSE", "TAP numbering");
    // Node writes `#` in a test name as `\#` and `\` as `\\`. A bare one before the word is a
    // directive, also without a space, so that no spelling of a skip is a pass.
    const text = result[3] ?? "";
    const mark = /(?<!\\)(?:\\\\)*(#)\s*(SKIP|TODO)/di.exec(text);
    const directive = mark?.[2];
    const name = (mark ? text.slice(0, mark.indices?.[1]?.[0]) : text).trimEnd();
    if (name === "") throw new Reject("PARSE", "TAP result without a name");
    let outcome: Outcome = result[1] ? "fail" : "pass";
    if (directive?.toUpperCase() === "SKIP") outcome = "skip";
    if (directive?.toUpperCase() === "TODO") outcome = "advisory";
    let children: Node[] = [];
    if (levels.length === depth + 2) {
      const inner = levels.pop();
      children = pending.pop() ?? [];
      if (!inner) throw new Reject("PARSE", "TAP nesting");
      const short = inner.plan === null || inner.plan !== inner.seen;
      if (short) complete = false;
      if (outcome === "pass" && inner.failed)
        throw new Reject("PARSE", "parent passes over a failed child");
      if (outcome === "pass" && short) outcome = "incomplete";
      // A parent passes when nothing below it ran. That is not a pass.
      if (outcome === "pass" && children.every((c) => c.outcome === "skip")) outcome = "skip";
      else if (
        outcome === "pass" &&
        children.every((c) => c.outcome === "skip" || c.outcome === "advisory")
      )
        outcome = "advisory";
    } else if (levels.length > depth + 2) throw new Reject("PARSE", "TAP nesting");
    if (outcome === "fail") level.failed = true;
    last = { name, outcome, children };
    siblings.push(last);
  }
  if (levels.length !== 1 || yaml !== null) complete = false;
  const top = levels[0];
  if (!top || top.plan === null || top.plan !== top.seen || top.seen === 0) complete = false;
  const walk = (nodes: Node[], path: string[]) => {
    for (const n of nodes) {
      out.add([...path, n.name], n.outcome);
      walk(n.children, [...path, n.name]);
    }
  };
  pending.forEach((nodes, depth) => {
    walk(nodes, depth === 0 ? [member] : [member, `unfinished-${depth}`]);
  });
  return { assertions: out.assertions, complete };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `forge test --json`: { "file:Contract": { test_results: { "name()": { status } } } } */
export function parseFoundry(text: string, _member: string, redact: Redactor): ParsedReport {
  const out = new Collector("foundry", redact);
  const root = parseStrictJson(text, { odd: "text" });
  if (!isObject(root)) throw new Reject("PARSE", "foundry root");
  let complete = Object.keys(root).length > 0;
  for (const [suite, value] of Object.entries(root)) {
    if (!isObject(value) || !isObject(value["test_results"]))
      throw new Reject("PARSE", "foundry suite");
    const tests = Object.entries(value["test_results"]);
    if (tests.length === 0) complete = false;
    for (const [name, result] of tests) {
      const status = isObject(result) ? result["status"] : undefined;
      const outcome =
        status === "Success"
          ? "pass"
          : status === "Failure"
            ? "fail"
            : status === "Skipped"
              ? "skip"
              : null;
      if (!outcome) throw new Reject("PARSE", "foundry status");
      out.add([suite, name], outcome);
    }
  }
  return { assertions: out.assertions, complete };
}

/** An absent list is empty. Anything else that is not a list is damage. */
function listOf(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Reject("PARSE", "expected a list");
  return value;
}

/** Playwright JSON reporter. A flaky test is advisory, never a pass. */
export function parsePlaywright(text: string, _member: string, redact: Redactor): ParsedReport {
  const out = new Collector("playwright", redact);
  const root = parseStrictJson(text, { odd: "text" });
  if (!isObject(root) || !Array.isArray(root["suites"]) || !Array.isArray(root["errors"]))
    throw new Reject("PARSE", "playwright root");
  let complete = root["errors"].length === 0;
  const visit = (suite: unknown, path: string[], depth: number): void => {
    if (!isObject(suite) || typeof suite["title"] !== "string" || depth > 20)
      throw new Reject("PARSE", "playwright suite");
    const here = [...path, suite["title"]];
    for (const spec of listOf(suite["specs"])) {
      if (!isObject(spec) || typeof spec["title"] !== "string" || !Array.isArray(spec["tests"]))
        throw new Reject("PARSE", "playwright spec");
      if (spec["tests"].length === 0) complete = false;
      for (const t of spec["tests"] as unknown[]) {
        if (!isObject(t) || typeof t["projectName"] !== "string" || !Array.isArray(t["results"]))
          throw new Reject("PARSE", "playwright test");
        const last = (t["results"] as unknown[]).at(-1);
        const lastStatus = isObject(last) ? last["status"] : undefined;
        let outcome: Outcome;
        if (t["status"] === "skipped") outcome = "skip";
        else if (lastStatus === undefined || lastStatus === "interrupted") outcome = "incomplete";
        else if (t["status"] === "flaky") outcome = "advisory";
        else if (t["status"] === "unexpected") outcome = "fail";
        // `expected` also covers test.fail(), where the test did fail.
        else if (t["status"] === "expected")
          outcome =
            lastStatus === "passed" && t["expectedStatus"] === "passed" ? "pass" : "advisory";
        else throw new Reject("PARSE", "playwright status");
        if (outcome === "incomplete") complete = false;
        out.add([...here, spec["title"], t["projectName"]], outcome);
      }
    }
    for (const child of listOf(suite["suites"])) visit(child, here, depth + 1);
  };
  for (const suite of root["suites"]) visit(suite, [], 0);
  if (out.assertions.length === 0) complete = false;
  return { assertions: out.assertions, complete };
}

export const PARSERS = {
  tap: parseTap,
  foundry: parseFoundry,
  playwright: parsePlaywright,
} as const;
