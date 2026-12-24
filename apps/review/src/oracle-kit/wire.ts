/** The only values that cross between an oracle and the code it judges. None of them can run. */
export type Data =
  undefined | null | boolean | number | bigint | string | Data[] | { [key: string]: Data };

const SPECIAL = "$data";

export function encode(value: unknown): unknown {
  switch (typeof value) {
    case "undefined":
      return { [SPECIAL]: "undefined" };
    case "bigint":
      return { [SPECIAL]: "bigint", text: String(value) };
    case "number":
      return Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : { [SPECIAL]: "number", text: Object.is(value, -0) ? "-0" : String(value) };
    case "string":
    case "boolean":
      return value;
    case "object":
      break;
    default:
      throw new Error("the value is not data");
  }
  if (value === null) return null;
  if (Array.isArray(value)) return Array.from(value, encode);
  const prototype: unknown = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Object.hasOwn(value, SPECIAL)) {
    throw new Error("the value is not data");
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
}

export function decode(value: unknown): Data {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object" || value === null) return value as Data;
  const fields = value as Record<string, unknown>;
  if (Object.hasOwn(fields, SPECIAL)) {
    if (fields[SPECIAL] === "undefined") return undefined;
    if (typeof fields["text"] !== "string") throw new Error("the value is not data");
    if (fields[SPECIAL] === "bigint") return BigInt(fields["text"]);
    if (fields[SPECIAL] === "number") return Number(fields["text"]);
    throw new Error("the value is not data");
  }
  // `fromEntries` defines own properties, so a key named __proto__ changes no prototype.
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decode(v)]));
}
