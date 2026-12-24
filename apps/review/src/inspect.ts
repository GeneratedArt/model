import type { ChangedFile } from "./trees.ts";

export interface Finding {
  rule: string;
  path: string;
  line: number | null;
}

const ASSERTION = /\b(assert|expect|should|deepEqual|strictEqual|throws|rejects|toBe|toEqual)\b/;
const SKIP = /\b(skip|todo|only|xit|xdescribe|fdescribe|fit)\b/;
const CONTROL_FILE =
  /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig.*\.json|\.npmrc|\.gitattributes|\.gitmodules|eslint\.config\.\w+|foundry\.toml|validate\.config\.json)$|^\.github\/|^scripts\//;

/** Changes that can turn a check green without fixing anything. */
export function inspectTests(files: ChangedFile[], isTest: (path: string) => boolean): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (CONTROL_FILE.test(file.path)) {
      findings.push({ rule: "check_configuration_changed", path: file.path, line: null });
    }
    if (!isTest(file.path)) continue;
    if (file.status === "deleted") {
      findings.push({ rule: "test_file_deleted", path: file.path, line: null });
    }
    for (const { line, text } of file.removed) {
      if (ASSERTION.test(text)) {
        findings.push({ rule: "assertion_removed_or_changed", path: file.path, line });
      }
    }
    for (const { line, text } of file.added) {
      if (SKIP.test(text)) findings.push({ rule: "skip_or_only_added", path: file.path, line });
    }
  }
  return findings;
}

const RISKS: [string, RegExp][] = [
  ["process_execution", /\bchild_process\b|\bexecSync\b|\bspawn(Sync)?\s*\(/],
  ["dynamic_code", /\beval\s*\(|\bnew Function\b|\bvm\b.*\brun/],
  [
    "network_access",
    /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bnode:(https?|net|dgram|tls)\b/,
  ],
  ["environment_access", /\bprocess\s*(\.\s*env|\[)/],
  ["html_injection", /\binnerHTML\b|\bouterHTML\b|\bdocument\.write\b/],
  ["unseeded_randomness", /\bMath\.random\b/],
  ["secret_like_value", /-----BEGIN [A-Z ]*PRIVATE KEY|\b(gh[pousr]_|AKIA|sk-)[A-Za-z0-9_-]{16,}/],
  ["dangerous_solidity", /\bdelegatecall\b|\bselfdestruct\b|\btx\.origin\b/],
];

/**
 * Pattern scan of added lines. It points a reviewer at places to look. It is not a security review
 * and an empty result does not mean a patch is safe.
 */
export function scanSecurity(files: ChangedFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (file.status !== "deleted" && file.mode !== "100644") {
      findings.push({ rule: "special_file_mode", path: file.path, line: null });
    }
    if (/(^|\/)(package\.json|pnpm-lock\.yaml)$/.test(file.path)) {
      findings.push({ rule: "dependency_change", path: file.path, line: null });
    }
    if (file.path.startsWith(".github/")) {
      findings.push({ rule: "workflow_change", path: file.path, line: null });
    }
    if (file.added.some(({ text }) => text.includes("\0"))) {
      findings.push({ rule: "binary_content", path: file.path, line: null });
    }
    for (const { line, text } of file.added) {
      // Bidirectional controls can make code display differently from how it runs.
      if (/[\u202a-\u202e\u2066-\u2069]/.test(text)) {
        findings.push({ rule: "hidden_text_direction", path: file.path, line });
      }
      for (const [rule, pattern] of RISKS) {
        if (pattern.test(text)) findings.push({ rule, path: file.path, line });
      }
    }
  }
  return findings;
}
