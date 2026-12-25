import type { FactSink } from "./facts.ts";
import { extractScript } from "./extract-ts.ts";

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

/** HTML, Liquid (Jekyll) and the markup half of an Astro file. */
export function extractMarkup(path: string, source: string, sink: FactSink): void {
  const at = (index: number, length: number): [number, number] => [
    lineAt(source, index),
    lineAt(source, index + length - 1),
  ];
  let body = source;
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (front?.[1] !== undefined) {
    const blank = front[0].replace(/[^\n]/g, " ");
    body = blank + source.slice(front[0].length);
    if (path.endsWith(".astro")) {
      extractScript(path, front[1], sink, { lineOffset: 1 });
    } else {
      const layout = /^layout:\s*["']?([\w-]+)/m.exec(front[1]);
      if (layout?.[1] !== undefined) {
        sink.add("layout_use", layout[1], ...at(front[0].indexOf(layout[0]), layout[0].length));
      }
    }
  }
  for (const m of body.matchAll(/\{%-?\s*include\s+([\w./-]+)/g)) {
    sink.add("include_use", m[1] ?? "", ...at(m.index, m[0].length));
  }
  const collections = new Set<string>();
  for (const m of body.matchAll(/\bsite\.(data\.\w+|projects|artists|galleries|posts)\b/g)) {
    const name = m[1] ?? "";
    if (collections.has(name)) continue;
    collections.add(name);
    sink.add("collection_use", name, ...at(m.index, m[0].length));
  }
  for (const m of body.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    sink.add("script_src", m[1] ?? "", ...at(m.index, m[0].length), null, {
      relative: !/^(https?:)?\/\/|^\/|^\{\{/.test(m[1] ?? ""),
    });
  }
  // The attribute may be a quoted string or an Astro `{`expression`}`.
  for (const m of body.matchAll(
    /<iframe\b[\s\S]*?\bsrc=(?:"([^"]*)"|'([^']*)'|\{([\s\S]*?)\}\s*(?=\/?>|\w+=))/gi,
  )) {
    const value = (m[1] ?? m[2] ?? m[3] ?? "").replace(/^`|`$/g, "");
    const close = body.indexOf(">", m.index + m[0].length);
    const tag = body.slice(m.index, close + 1);
    const range = at(m.index, tag.length);
    sink.add("iframe_src", value, ...range, null, {
      sandbox: /\bsandbox=["']([^"']*)["']/i.exec(tag)?.[1] ?? "",
    });
    if (value.includes("/render?")) sink.add("render_url", value, ...range);
  }
  if (!/^<base\b|<base\b/i.test(body)) {
    // Recorded so the preview analysis can show that relative URLs have no rewritten base.
    const head = /<head[^>]*>/i.exec(body);
    if (head) sink.add("heading", "head-without-base", ...at(head.index, head[0].length));
  }
  for (const m of body.matchAll(/<script\b(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const content = m[2] ?? "";
    if (
      content.trim() === "" ||
      /application\/(ld\+)?json/.test(m[1] ?? "") ||
      /\{[{%]/.test(content)
    )
      continue;
    const start = lineAt(source, m.index + m[0].indexOf(">") + 1);
    extractScript("inline.js", content, sink, { lineOffset: start - 1 });
  }
}

export function extractMarkdown(source: string, sink: FactSink): void {
  const lines = source.split("\n");
  const heads: { name: string; line: number }[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const m = fenced ? null : /^(#{1,6})\s+(.+)$/.exec(line);
    if (m?.[2] !== undefined) heads.push({ name: m[2].trim(), line: index + 1 });
  });
  heads.forEach((head, index) => {
    const next = heads[index + 1];
    sink.add("heading", head.name, head.line, next ? next.line - 1 : lines.length);
  });
}
