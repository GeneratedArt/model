import ts from "typescript";
import { LineCounter, isMap, isScalar, isSeq, parseDocument, type Node as YamlNode } from "yaml";
import type { FactSink, Member } from "./facts.ts";

function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = source.indexOf("\n"); i !== -1 && i < index; i = source.indexOf("\n", i + 1))
    line += 1;
  return line;
}

/** Wrangler TOML, read line by line so that every binding keeps its own location. */
export function extractWranglerToml(source: string, sink: FactSink): void {
  interface Section {
    name: string;
    start: number;
    end: number;
    values: Map<string, string>;
  }
  const sections: Section[] = [{ name: "", start: 1, end: 1, values: new Map() }];
  let nestedArray = "";
  source.split("\n").forEach((raw, index) => {
    const line = index + 1;
    const value = raw.trim();
    if (value === "" || value.startsWith("#")) return;
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(value);
    if (header?.[1] !== undefined) {
      sections.push({ name: header[1], start: line, end: line, values: new Map() });
      return;
    }
    const section = sections.at(-1);
    if (section === undefined) return;
    section.end = line;
    const assign = /^([\w-]+)\s*=\s*(.+)$/.exec(value);
    if (assign?.[1] !== undefined && assign[2] !== undefined) {
      section.values.set(assign[1], assign[2].replace(/^"(.*)"$/, "$1"));
      nestedArray = assign[1];
    }
    for (const m of value.matchAll(/pattern\s*=\s*"([^"]+)"/g)) {
      if (nestedArray === "routes") {
        sink.add("worker_route", m[1] ?? "", line, line, null, {
          environment: /^env\.([^.]+)/.exec(section.name)?.[1] ?? "",
        });
      }
    }
  });
  const root = sections[0];
  if (root?.values.has("name")) {
    sink.add("worker", root.values.get("name") ?? "", root.start, root.end, null, {
      main: root.values.get("main") ?? "",
    });
  }
  const bindingName: Record<string, string> = {
    d1_databases: "database_name",
    kv_namespaces: "id",
    r2_buckets: "bucket_name",
    "queues.producers": "queue",
    browser: "",
  };
  for (const section of sections) {
    const environment = /^env\.([^.]+)/.exec(section.name)?.[1] ?? "";
    const type = section.name.replace(/^env\.[^.]+\.?/, "");
    const at = [section.start, section.end] as const;
    if (environment !== "" && type === "") {
      sink.add("worker_env", environment, ...at, null, { keys: [...section.values.keys()] });
      const inline = section.values.get("vars") ?? "";
      for (const m of inline.matchAll(/(\w+)\s*=\s*"([^"]*)"/g)) {
        sink.add("worker_binding", m[1] ?? "", ...at, null, {
          bindingType: "vars",
          resource: m[2] ?? "",
          environment,
        });
      }
    }
    if (type in bindingName) {
      const key = bindingName[type] ?? "";
      sink.add("worker_binding", section.values.get("binding") ?? "", ...at, null, {
        bindingType: type,
        resource: key === "" ? "" : key === "id" ? "" : (section.values.get(key) ?? ""),
        environment,
      });
    }
    if (type === "vars") {
      for (const [name, value] of section.values) {
        sink.add("worker_binding", name, ...at, null, {
          bindingType: "vars",
          resource: value,
          environment,
        });
      }
    }
    if (type === "queues.consumers") {
      sink.add("queue_consumer", section.values.get("queue") ?? "", ...at, null, {
        maxRetries: section.values.get("max_retries") ?? "",
        deadLetterQueue: section.values.get("dead_letter_queue") ?? "",
        environment,
      });
    }
    if (type === "triggers") {
      sink.add("worker_cron", section.values.get("crons") ?? "", ...at);
    }
  }
}

/** Wrangler JSONC. The TypeScript JSON reader is used because it keeps positions and comments. */
export function extractWranglerJson(path: string, source: string, sink: FactSink): void {
  const sf = ts.parseJsonText(path, source);
  const object = sf.statements[0]?.expression;
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  const line = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  for (const prop of object.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = prop.name.getText(sf).replace(/"/g, "");
    const at = [line(prop.getStart(sf)), line(prop.end)] as const;
    if (key === "name" && ts.isStringLiteral(prop.initializer)) {
      sink.add("worker", prop.initializer.text, ...at, null, { main: "" });
    }
    if (key === "assets") {
      sink.add("worker_binding", "assets", ...at, null, {
        bindingType: "assets",
        resource: /"directory":\s*"([^"]+)"/.exec(prop.initializer.getText(sf))?.[1] ?? "",
        environment: "",
      });
    }
  }
}

export function extractPackageJson(path: string, source: string, sink: FactSink): void {
  const sf = ts.parseJsonText(path, source);
  const object = sf.statements[0]?.expression;
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  const line = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  for (const prop of object.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = prop.name.getText(sf).replace(/"/g, "");
    if (key === "name" && ts.isStringLiteral(prop.initializer)) {
      sink.add("package", prop.initializer.text, line(prop), line(prop));
    }
    if (!ts.isObjectLiteralExpression(prop.initializer)) continue;
    for (const inner of prop.initializer.properties) {
      if (!ts.isPropertyAssignment(inner) || !ts.isStringLiteral(inner.initializer)) continue;
      const name = inner.name.getText(sf).replace(/"/g, "");
      if (key === "scripts") {
        sink.add("package_script", name, line(inner), line(inner), null, {
          command: inner.initializer.text,
        });
      } else if (/ependencies$/.test(key)) {
        sink.add("import", name, line(inner), line(inner), null, {
          names: [],
          manifest: key,
          range: inner.initializer.text,
        });
      }
    }
  }
}

/** `contracts/deployments/<chain>.json`. Null addresses are evidence of absence and are kept. */
export function extractDeployment(source: string, sink: FactSink): void {
  const record = JSON.parse(source) as Record<string, unknown>;
  const contracts = record["contracts"];
  const entries =
    typeof contracts === "object" && contracts !== null ? Object.entries(contracts) : [];
  const show = (value: unknown): string => (typeof value === "string" ? value : "null");
  sink.add("deployment", String(record["chainId"]), 1, source.trimEnd().split("\n").length, null, {
    network: show(record["network"]),
    deployedAt: show(record["deployedAt"]),
    contracts: entries.map(([name, value]) => `${name}=${show(value)}`),
  });
}

export function extractWorkflow(source: string, sink: FactSink): void {
  const counter = new LineCounter();
  const doc = parseDocument(source, { lineCounter: counter });
  const [error] = doc.errors;
  if (error) {
    const line = counter.linePos(error.pos[0]).line;
    sink.add("parse_error", "workflow", line, line, null, {
      message: error.message.split("\n")[0] ?? "",
      count: doc.errors.length,
    });
    // A workflow that does not parse has no trustworthy triggers or jobs.
    return;
  }
  const at = (node: unknown): [number, number] => {
    const range = (node as YamlNode | null)?.range;
    if (!range) return [1, 1];
    const start = counter.linePos(range[0]).line;
    return [start, Math.max(start, counter.linePos(Math.max(range[0], range[1] - 1)).line)];
  };
  const root = doc.contents;
  if (!isMap(root)) return;
  const name = root.get("name");
  // GitHub rejects a workflow with any other top-level key.
  const known = /^(name|run-name|on|permissions|env|defaults|concurrency|jobs)$/;
  const unknown = root.items.filter((i) => !known.test(String(i.key)));
  sink.add("workflow", typeof name === "string" ? name : "(unnamed)", ...at(root), null, {
    unknownKeys: unknown.map((i) => String(i.key)),
    unknownKeyLine: unknown[0] ? at(unknown[0].key)[0] : 0,
  });
  const pair = (key: string): { key: unknown; value: unknown } | undefined =>
    root.items.find((i) => isScalar(i.key) && String(i.key.value) === key);
  const on = pair("on")?.value;
  if (isScalar(on)) sink.add("workflow_trigger", String(on.value), ...at(on), null, { filter: "" });
  if (isSeq(on))
    for (const i of on.items)
      sink.add("workflow_trigger", String(i), ...at(i), null, { filter: "" });
  if (isMap(on)) {
    for (const item of on.items) {
      const [start] = at(item.key);
      const [, end] = isMap(item.value) ? at(item.value) : at(item.key);
      sink.add("workflow_trigger", String(item.key), start, end, null, {
        filter: isMap(item.value) ? JSON.stringify(item.value.toJSON()) : "",
      });
    }
  }
  const jobs = pair("jobs")?.value;
  if (isMap(jobs)) {
    for (const job of jobs.items) {
      if (!isMap(job.value)) continue;
      const id = String(job.key);
      const needs = (job.value.toJSON() as { needs?: unknown }).needs;
      sink.add("workflow_job", id, at(job.key)[0], at(job.value)[1], null, {
        needs: Array.isArray(needs) ? needs.map(String) : typeof needs === "string" ? [needs] : [],
      });
      const steps = job.value.get("steps");
      if (!isSeq(steps)) continue;
      for (const step of steps.items) {
        if (!isMap(step)) continue;
        const uses = step.get("uses");
        const run = step.get("run");
        const label = step.get("name");
        sink.add(
          "workflow_step",
          typeof label === "string" ? label : typeof uses === "string" ? uses : "run",
          ...at(step),
          id,
          {
            uses: typeof uses === "string" ? uses : "",
            run: typeof run === "string" ? run.trim() : "",
          },
        );
      }
    }
  }
  source.split("\n").forEach((text, index) => {
    // Only the name is recorded. Values never appear in a workflow file.
    for (const m of text.matchAll(/\bsecrets\.(\w+)/g)) {
      sink.add("secret_ref", m[1] ?? "", index + 1, index + 1);
    }
  });
}

export function extractMigration(source: string, sink: FactSink): void {
  for (const m of source.matchAll(
    /CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)\s*\(([\s\S]*?)\n\);/gi,
  )) {
    const start = lineAt(source, m.index);
    const end = lineAt(source, m.index + m[0].length - 1);
    const columns: Member[] = [];
    const references: string[] = [];
    (m[2] ?? "").split("\n").forEach((line, offset) => {
      const column = /^\s*(\w+)\s+(TEXT|INTEGER|REAL|BLOB|NUMERIC)\b(.*)$/i.exec(line);
      if (column?.[1] !== undefined && column[2] !== undefined) {
        columns.push({
          name: column[1],
          type: column[2].toUpperCase(),
          optional: !/NOT NULL|PRIMARY KEY/i.test(column[3] ?? ""),
          line: start + offset,
        });
      }
      const ref = /REFERENCES\s+(\w+)/i.exec(line);
      if (ref?.[1] !== undefined) references.push(ref[1].toLowerCase());
    });
    sink.add("sql_table", (m[1] ?? "").toLowerCase(), start, end, null, {
      members: columns,
      references,
    });
  }
  for (const m of source.matchAll(
    /CREATE (?:UNIQUE )?INDEX(?: IF NOT EXISTS)?\s+(\w+)\s+ON\s+(\w+)\s*\(([^)]*)\)/gi,
  )) {
    const line = lineAt(source, m.index);
    sink.add("sql_index", m[1] ?? "", line, line, null, {
      table: (m[2] ?? "").toLowerCase(),
      columns: m[3] ?? "",
    });
  }
}
