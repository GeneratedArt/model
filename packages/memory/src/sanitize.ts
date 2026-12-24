const RULES: readonly (readonly [string, RegExp])[] = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  [
    "credential",
    /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-[\w-]{20,}|\b[sr]k_(?:live|test)_\w{16,}|\bxox[a-z]-[\w-]{10,}|\bAIza[\w-]{35}|\bglpat-[\w-]{20,}|\bBearer\s+[\w.~+/-]{16,}/,
  ],
  // A named secret with a value. `token: string` in a lesson about code has no digit and is fine.
  [
    "credential",
    /\b(?:pass(?:word|wd)|pwd)\s*=\s*["']?[^\s"']{4,}|(?:secret|api[_-]?key|access[_-]?key|token|password)["']?\s*[:=]\s*["']?(?=[^\s"']*\d)[^\s"']{8,}/i,
  ],
  // 40 characters of mixed case with a digit, as in an AWS secret key. Git hashes are lower case.
  [
    "credential",
    /(?<![\w/+])(?=[\w/+]*[a-z])(?=[\w/+]*[A-Z])(?=[\w/+]*\d)[A-Za-z0-9/+]{40}(?![\w/+=])/,
  ],
  ["private_link", /(?:drive|docs)[.]google[.]com/i],
  // A bare Drive ID. The look-ahead leaves hashes in plain hex alone.
  ["private_link", /(?<![\w-])(?![0-9a-f]+(?![\w-]))(?:1[\w-]{32,43}|0[AB][\w-]{17,26})(?![\w-])/],
  ["email_address", /[\w.+-]+@[\w-]+\.[a-z]{2,}/i],
  ["terminal_output", /^##\[(?:error|group)\]/m],
];

/** A lesson is one written statement. Logs, credentials and personal data are refused, not edited. */
export function statementProblems(statement: string): string[] {
  const out = RULES.filter(([, pattern]) => pattern.test(statement)).map(([name]) => name);
  if (statement.includes("\u001B[")) out.push("terminal_output");
  if (statement.split("\n").length > 12 || statement.length > 2000) out.push("not_atomic");
  return [...new Set(out)];
}
