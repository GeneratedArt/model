/**
 * A fact is one thing read from one blob, with the exact lines it was read from.
 * Extraction is a pure function of (path, bytes), so facts are cached by blob SHA.
 * Everything that needs a second file happens later, in link.ts.
 */
export type FactValue = string | number | boolean | null | readonly string[] | readonly Member[];

export interface Member {
  readonly name: string;
  readonly optional: boolean;
  readonly type: string;
  readonly line: number;
}

export type FactKind =
  | "symbol"
  | "record_type"
  | "union_type"
  | "import"
  | "call"
  | "router"
  | "route"
  | "mount"
  | "middleware"
  | "binding_use"
  | "queue_send"
  | "sql"
  | "message_emit"
  | "message_listen"
  | "timer_fallback"
  | "global_write"
  | "guard_throw"
  | "validator"
  | "abi_event"
  | "http_call"
  | "browser_navigation"
  | "render_url"
  | "drizzle_table"
  | "sql_table"
  | "sql_index"
  | "worker"
  | "worker_binding"
  | "queue_consumer"
  | "worker_route"
  | "worker_cron"
  | "worker_env"
  | "sol_contract"
  | "sol_function"
  | "sol_event"
  | "sol_error"
  | "sol_modifier"
  | "sol_emit"
  | "sol_call"
  | "sol_test"
  | "workflow"
  | "workflow_trigger"
  | "workflow_job"
  | "workflow_step"
  | "secret_ref"
  | "layout_use"
  | "include_use"
  | "collection_use"
  | "script_src"
  | "iframe_src"
  | "heading"
  | "package"
  | "package_script"
  | "deployment"
  | "upstream_document"
  | "native_unresolved"
  | "shader_interface"
  | "constant_value"
  | "parse_error";

export interface Fact {
  readonly kind: FactKind;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  /** Name of the enclosing symbol or route, when there is one. */
  readonly scope: string | null;
  readonly data: Readonly<Record<string, FactValue>>;
}

export function text(fact: Fact, key: string): string {
  const value = fact.data[key];
  return typeof value === "string" ? value : "";
}

export function list(fact: Fact, key: string): readonly string[] {
  const value = fact.data[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function members(fact: Fact): readonly Member[] {
  const value = fact.data["members"];
  return Array.isArray(value)
    ? value.filter((item): item is Member => typeof item === "object")
    : [];
}

export class FactSink {
  readonly facts: Fact[] = [];
  add(
    kind: FactKind,
    name: string,
    start: number,
    end: number,
    scope: string | null = null,
    data: Record<string, FactValue> = {},
  ): void {
    this.facts.push({ kind, name, start, end, scope, data });
  }
}

/**
 * Line of an offset, counting `\n` alone, as Git and `sliceLines` do. TypeScript also breaks lines
 * at a lone CR, U+2028 and U+2029.
 */
export function lineCounter(source: string): (offset: number) => number {
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset) => {
    let [low, high] = [0, starts.length];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
}
