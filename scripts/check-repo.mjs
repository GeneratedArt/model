// Guards for a public repository: no secrets, private links, weights, databases or oversized
// files. Checks tracked and staged files. A backstop for review, not a replacement for it.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const MAX_BYTES = 512 * 1024;
const FORBIDDEN_FILES =
  /(^|\/)(\.env(\..*)?|id_(rsa|ed25519))$|\.(gguf|safetensors|mlx|bin|pt|onnx|sqlite|db|pem|key|p12)$/i;
const FORBIDDEN_TEXT = [
  // Written with classes so this file does not match itself.
  ["private Drive link", /(?:drive|docs)[.]google[.]com\/[a-z]/i],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["API key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/],
];

const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: root,
    encoding: "utf8",
  },
)
  .split("\0")
  .filter(Boolean);

const problems = [];
for (const file of files) {
  const stat = statSync(`${root}${file}`, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) continue;
  if (FORBIDDEN_FILES.test(file)) problems.push(`${file}: file type is never committed`);
  if (stat.size > MAX_BYTES) {
    problems.push(`${file}: larger than ${MAX_BYTES} bytes`);
    continue;
  }
  const text = readFileSync(`${root}${file}`, "utf8");
  for (const [label, pattern] of FORBIDDEN_TEXT) {
    if (pattern.test(text)) problems.push(`${file}: contains a ${label}`);
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`Checked ${files.length} files.`);
