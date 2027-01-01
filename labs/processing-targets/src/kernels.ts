import { readFileSync } from "node:fs";

function core(file: string, marker: string) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const start = `${marker} BEGIN PORTABLE KERNEL\n`;
  const end = `\n${marker} END PORTABLE KERNEL`;
  const from = source.indexOf(start);
  const to = source.indexOf(end);
  if (from < 0 || to < from) throw new Error("portable_kernel_section_missing");
  return source.slice(from + start.length, to);
}

export const PYTHON_KERNEL = core("./portable_kernel.py", "#");
export const JAVA_KERNEL = core("./PortableKernel.java", "//");
