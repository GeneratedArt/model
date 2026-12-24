// Runs every workspace test, or only those under the given paths.
//   node scripts/test.mjs [--coverage] [path ...]
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const coverage = args.includes("--coverage");
const roots = args.filter((arg) => !arg.startsWith("--")).map((arg) => arg.replace(/\/+$/, ""));

const files = globSync("*/*/test/**/*.test.ts", {
  cwd: root,
  exclude: (name) => name === "node_modules",
})
  .filter((file) => roots.length === 0 || roots.some((r) => file === r || file.startsWith(`${r}/`)))
  .sort();

if (files.length === 0) {
  // An empty selection is a failure. A missing test must never read as a pass.
  console.error(`No test files matched: ${roots.join(", ") || "(all)"}`);
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [
    "--disable-warning=ExperimentalWarning",
    "--test",
    ...(coverage ? ["--experimental-test-coverage", "--test-coverage-exclude=**/test/**"] : []),
    ...files,
  ],
  { cwd: root, stdio: "inherit" },
);
process.exit(result.status ?? 1);
