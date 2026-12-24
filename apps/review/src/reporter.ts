import { relative } from "node:path";

/** Loaded by `node --test`. Writes one JSON line per finished test and test file, and for coverage. */
interface Event {
  type: string;
  data: {
    name?: string;
    nesting?: number;
    file?: string;
    skip?: string | boolean;
    todo?: string | boolean;
    details?: { type?: string; error?: { cause?: { code?: string }; failureType?: string } };
    summary?: { files: { path: string; lines: { line: number; count: number }[] }[] };
  };
}

export default async function* reporter(source: AsyncIterable<Event>): AsyncGenerator<string> {
  const stack: string[] = [];
  const cwd = process.cwd();
  for await (const { type, data } of source) {
    const nesting = data.nesting ?? 0;
    // Names can hold the absolute path of a temporary checkout, which must not enter evidence.
    const name = (data.name ?? "").replaceAll(`${cwd}/`, "");
    if (type === "test:start") {
      stack.length = nesting;
      stack[nesting] = name;
    } else if (type === "test:summary" && data.file !== undefined) {
      yield `${JSON.stringify({ kind: "file", file: relative(cwd, data.file) })}\n`;
    } else if (type === "test:pass" || type === "test:fail") {
      const file = data.file === undefined ? "" : relative(cwd, data.file);
      // A crashed file is reported as a failed test named after itself. A pass under that name is no
      // end: the file held no tests, or it exited early and hid the tests that were still to come.
      if (nesting === 0 && name === file && type === "test:fail")
        yield `${JSON.stringify({ kind: "file", file })}\n`;
      const path = [...stack.slice(0, nesting), name].join(" > ");
      const outcome =
        data.skip !== undefined && data.skip !== false
          ? "skip"
          : data.todo !== undefined && data.todo !== false
            ? "todo"
            : type === "test:pass"
              ? "pass"
              : "fail";
      const cause = data.details?.error?.cause?.code;
      yield `${JSON.stringify({
        kind: data.details?.type === "suite" ? "suite" : "test",
        id: `${file}: ${path}`,
        outcome,
        assertion: type === "test:fail" ? cause === "ERR_ASSERTION" : null,
      })}\n`;
    } else if (type === "test:coverage") {
      for (const f of data.summary?.files ?? []) {
        yield `${JSON.stringify({
          kind: "coverage",
          file: relative(cwd, f.path),
          covered: f.lines.filter((l) => l.count > 0).map((l) => l.line),
          uncovered: f.lines.filter((l) => l.count === 0).map((l) => l.line),
        })}\n`;
      }
    }
  }
}
