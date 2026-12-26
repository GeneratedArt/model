import { ALIAS_PATTERN } from "../../core/contracts/index.ts";

export const REF_PATTERN = "^[a-z]{2,12}_[A-Za-z0-9_-]{8,64}$";

const MAX_DEPTH = 12;

/** Names that would let a caller supply authority, a target address or code. */
const FORBIDDEN_INPUT =
  /^(role|roles|scope|scopes|permissions?|principal|actor|user|project|projectkey|environment|env|grant|policy|approval|approved|account|zone|url|uri|host|hostname|endpoint|method|headers?|body|sql|graphql|command|cmd|argv|args|shell|script|code|javascript|deadline|requestid)$/;
const SECRET_NAME =
  /(token|secret|passw|credential|apikey|authorization|bearer|cookie|privatekey|vault|session)/;
/** An `...Id` names a provider object. Callers use aliases, and answers do too. */
const PROVIDER_ID = /[a-z0-9](Id|ID|_id)$/;
/**
 * Output names that sound like a secret or an ID and were reviewed. `secrets` is a count,
 * `sessionIdentifiers` says where an API looks for one, and `buildsId` is a word such as `matches`.
 */
const REVIEWED_OUTPUT = new Set(["secrets", "sessionIdentifiers", "buildsId"]);

const isSchema = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  object: ["properties", "required", "additionalProperties"],
  array: ["items", "minItems", "maxItems", "uniqueItems"],
  string: ["minLength", "maxLength", "pattern", "enum"],
  integer: ["minimum", "maximum", "enum"],
  number: ["minimum", "maximum"],
  boolean: [],
  null: [],
};
const COMMON = ["type", "description", "title"];

/**
 * Every way a tool schema is too loose or asks for something a caller must not supply.
 * A schema is closed at every depth, and every string, list and number in it is bounded.
 */
export function schemaProblems(schema: unknown, side: "input" | "output"): string[] {
  const out: string[] = [];
  const visit = (node: unknown, at: string, depth: number): void => {
    if (depth > MAX_DEPTH) return void out.push(`${at}: nested too deeply`);
    if (!isSchema(node)) return void out.push(`${at}: is not a schema object`);
    if ("const" in node) {
      for (const key of Object.keys(node))
        if (key !== "const" && !COMMON.includes(key)) out.push(`${at}: ${key} beside const`);
      return;
    }
    const choice = ["oneOf", "anyOf"].find((key) => key in node);
    if (choice) {
      const options = node[choice];
      for (const key of Object.keys(node))
        if (key !== choice && !COMMON.includes(key)) out.push(`${at}: ${key} beside ${choice}`);
      if (!Array.isArray(options) || options.length === 0)
        out.push(`${at}: ${choice} has no options`);
      else
        options.forEach((option, i) => {
          visit(option, `${at}/${choice}/${i}`, depth + 1);
        });
      return;
    }
    const values = node["enum"];
    const words = Array.isArray(values) && values.every((value) => typeof value === "string");
    const type = node["type"] ?? (words ? "string" : undefined);
    const allowed = typeof type === "string" ? KEYWORDS[type] : undefined;
    if (!allowed) return void out.push(`${at}: needs one known type`);
    for (const key of Object.keys(node))
      if (!allowed.includes(key) && !COMMON.includes(key))
        out.push(`${at}: ${key} is not supported here`);
    if (type === "object") {
      if (node["additionalProperties"] !== false) out.push(`${at}: is open to unknown properties`);
      const properties = node["properties"] ?? {};
      if (!isSchema(properties)) return void out.push(`${at}: properties is not an object`);
      const required: unknown = node["required"] ?? [];
      if (!Array.isArray(required) || required.some((name) => !(String(name) in properties)))
        out.push(`${at}: requires a property it does not define`);
      for (const [name, value] of Object.entries(properties)) {
        const where = `${at}/${name}`;
        nameProblem(name, side, value, where, out);
        visit(value, where, depth + 1);
      }
    } else if (type === "array") {
      if (!Number.isInteger(node["maxItems"])) out.push(`${at}: list has no maxItems`);
      visit(node["items"], `${at}/items`, depth + 1);
    } else if (type === "string") {
      // The alias pattern has its own limit of 63 characters.
      const bounded = "enum" in node || node["pattern"] === ALIAS_PATTERN;
      if (!bounded && !Number.isInteger(node["maxLength"]))
        out.push(`${at}: text has no maxLength`);
    } else if ((type === "integer" || type === "number") && side === "input") {
      if (!("enum" in node) && (node["minimum"] === undefined || node["maximum"] === undefined))
        out.push(`${at}: number has no range`);
    }
  };
  if (!isSchema(schema) || schema["type"] !== "object") return ["/: root is not an object schema"];
  visit(schema, "", 0);
  return out;
}

function nameProblem(
  name: string,
  side: "input" | "output",
  value: unknown,
  at: string,
  out: string[],
): void {
  if (!/^[a-z][A-Za-z0-9]{0,39}$/.test(name)) return void out.push(`${at}: name is not camelCase`);
  if (side === "output" && REVIEWED_OUTPUT.has(name)) return;
  const plain = name.toLowerCase();
  if (SECRET_NAME.test(plain)) out.push(`${at}: names a secret`);
  if (PROVIDER_ID.test(name)) out.push(`${at}: names a provider identifier; use an alias`);
  if (side === "output") return;
  if (FORBIDDEN_INPUT.test(plain)) out.push(`${at}: a caller must not supply this`);
  const node = isSchema(value) && value["type"] === "array" ? value["items"] : value;
  const pattern = isSchema(node) ? node["pattern"] : undefined;
  if (/Alias(es)?$/.test(name) && pattern !== ALIAS_PATTERN) out.push(`${at}: is not an alias`);
  if (/Refs?$/.test(name) && pattern !== REF_PATTERN) out.push(`${at}: is not an opaque reference`);
}

/** Aliases named anywhere in a validated input, so that policy can check each of them. */
export function aliasesIn(input: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, isAlias: boolean): void => {
    if (typeof value === "string") {
      if (isAlias) found.add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, isAlias);
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) visit(item, /Alias(es)?$/.test(key));
    }
  };
  visit(input, false);
  return [...found].sort();
}
