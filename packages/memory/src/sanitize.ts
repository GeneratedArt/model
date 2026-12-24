const RULES: readonly (readonly [string, RegExp])[] = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  [
    "credential",
    /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-[\w-]{20,}|\b[sr]k_(?:live|test)_\w{16,}|\bxox[a-z]-[\w-]{10,}|\bAIza[\w-]{35}|\bglpat-[\w-]{20,}|\bBearer\s+[\w.~+/-]{16,}/,
  ],
  ["private_link", /(?:drive|docs)[.]google[.]com/i],
  ["email_address", /[\w.+-]+@[\w-]+\.[a-z]{2,}/i],
  ["terminal_output", /^##\[(?:error|group)\]/m],
];

/** A lesson is one written statement. Logs, credentials and personal data are refused, not edited. */
export function statementProblems(statement: string): string[] {
  const out = RULES.filter(([, pattern]) => pattern.test(statement)).map(([name]) => name);
  if (statement.includes("\u001B[")) out.push("terminal_output");
  if (statement.split("\n").length > 12 || statement.length > 2000) out.push("not_atomic");
  return out;
}
