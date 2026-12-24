/**
 * What follows a name when it is clearly no value: a type, a call, a variable, a placeholder. Each
 * has to be the whole word, or a value could hide behind it.
 */
const REFERENCES: readonly RegExp[] = [
  /^(?:string|str|text|null|undefined|unknown|any|required|optional)(?![\w-])/i,
  /^[\w.]*\(/,
  /^(?:\w+\.)*env\.[A-Za-z_]+(?!\w)/,
  /^(?:this|self|req|request|body|input|config|ctx|options|opts|props|params|args|user|session|settings|secrets|data|form)(?:\.[A-Za-z_]+)*\.[a-z_]*(?:pass|password|passwd|pwd|token|secret|key|hash)(?!\w|\.\w)/i,
  // The form has to show that it is a variable, because `password=mypassword` is a real password.
  /^[a-z]+(?:[A-Z][a-z]+)*(?:Token|Password|Secret|Key|Hash)(?!\w)/,
  /^(?:[A-Z]+_)+(?:TOKEN|PASSWORD|SECRET|KEY|HASH)(?!\w)/,
  /^(?:\$\{[^}\s]*\}|\{\{[^}]*\}\}|<[a-z][^>]*>|\*{3,}|\[redacted\])(?![\w*-])/i,
];
/** A rule about passwords. Anything less clear than these openings is refused. */
const RULE =
  /^(?:must|should|shall|may|can|cannot|is|are|was|were|has|needs)\s+(?:(?:not|never|always|only)\s+)?(?:be|been|have|contain|match|come|stay|expire|to|at|hashed|stored|checked|compared|sent|set|read|kept|encrypted|required|missing|empty|validated|rejected)\b/i;
/** Letters with digits, as in a password. Names of algorithms and sizes look the same. */
const MIXED = /^(?=.*[a-z])(?=.*\d).{6,}$/i;
const ALGORITHM = /^(?:sha-?\d+|argon2\w*|pbkdf2|base64\w*|utf-?\d+|aes-?\d+\S*|\d+-?[a-z]+)$/i;

function isReference(rest: string): boolean {
  if (REFERENCES.some((r) => r.test(rest))) return true;
  if (!RULE.test(rest)) return false;
  const words = (rest.split("\n")[0] ?? "")
    .split(/[\s"'`(),;]+/)
    .map((w) => w.replace(/[.:!?]+$/, ""));
  return !words.some((w) => MIXED.test(w) && !ALGORITHM.test(w));
}

/** A name, and what a value after it looks like. */
const NAMED: readonly (readonly [RegExp, RegExp])[] = [
  [/(?:password|passwd|passphrase|pwd)["']?\s*[:=]\s*/gi, /^["']?[^\s"'=]{4,}/],
  [
    /(?:secret|api[_-]?key|access[_-]?key|private[_-]?key|token)["']?\s*=\s*/gi,
    /^["']?[^\s"'=>]{8,}/,
  ],
  [
    /(?:secret|api[_-]?key|access[_-]?key|private[_-]?key|token)["']?\s*:\s*/gi,
    /^["']?(?=[^\s"']*\d)[^\s"']{8,}/,
  ],
  // Without a digit only a longer name says enough: "token: authentication" is prose.
  [/(?:client|app|shared|webhook)[_-]?secret["']?\s*:\s*/gi, /^["']?[^\s"']{8,}/],
  // `pass: 254` is a test result.
  [/\b(?:pw|pass)\s*[:=]\s*/gi, /^["']?(?=[^\s"']*[a-z])(?=[^\s"']*\d)[^\s"',;]{6,}/i],
];
function namesSecret(statement: string): boolean {
  return NAMED.some(([name, value]) =>
    [...statement.matchAll(name)].some((m) => {
      const rest = statement.slice(m.index + m[0].length);
      return value.test(rest) && !isReference(rest);
    }),
  );
}

const RULES: readonly (readonly [string, RegExp])[] = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  [
    "credential",
    /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-[\w-]{20,}|\b[sr]k_(?:live|test)_\w{16,}|\bxox[a-z]-[\w-]{10,}|\bAIza[\w-]{35}|\bnpm_[A-Za-z0-9]{30,}|\bglpat-[\w-]{20,}|\bBearer\s+[\w.~+/-]{16,}/,
  ],
  ["credential", /\bbearer\s+(?=[\w.~+/-]*\d)[\w.~+/-]{16,}/i],
  // An address with a password in it.
  ["credential", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:(?!\$\{|<)[^\s@/]+@/i],
  ["credential", /private[ _-]?key["']?\s*(?:[:=]|is)?\s*["']?(?:0x)?[0-9a-f]{64}\b/i],
  // Twelve words or more after the name of a wallet phrase.
  [
    "credential",
    /\b(?:seed|mnemonic|recovery)(?: phrase)?["']?\s*[:=]\s*["']?(?:[a-z]+\s+){11}[a-z]+/i,
  ],
  // A JSON web token, and a webhook address that anyone can post to.
  [
    "credential",
    /\beyJ[\w-]{8,}\.[\w-]{8,}\.|hooks[.]slack[.]com\/(?:services|workflows)\/|discord(?:app)?[.]com\/api\/webhooks\//i,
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
  // Checked first, because the patterns are slow on a very long text.
  if (statement.length > 2000) return ["not_atomic"];
  const out = RULES.filter(([, pattern]) => pattern.test(statement)).map(([name]) => name);
  if (namesSecret(statement)) out.push("credential");
  if (statement.includes("\u001B[")) out.push("terminal_output");
  if (statement.split("\n").length > 12) out.push("not_atomic");
  return [...new Set(out)];
}
