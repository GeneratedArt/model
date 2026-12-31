import { readFileSync } from "node:fs";

const MAX_FRAME_BYTES = 65_536;
const schema = JSON.parse(readFileSync(new URL("./frame.schema.json", import.meta.url), "utf8"));

function matches(rule, value) {
  if ("oneOf" in rule) return rule.oneOf.filter((choice) => matches(choice, value)).length === 1;
  if ("anyOf" in rule) return rule.anyOf.some((choice) => matches(choice, value));
  if ("const" in rule) return value === rule.const;
  if ("enum" in rule) return rule.enum.includes(value);
  switch (rule.type) {
    case "string": {
      if (typeof value !== "string" || /\p{Surrogate}/u.test(value)) return false;
      if ("pattern" in rule) return value.match(new RegExp(rule.pattern, "u"))?.[0] === value;
      const length = [...value].length;
      return rule.minLength <= length && length <= rule.maxLength;
    }
    case "integer":
      return Number.isSafeInteger(value) && rule.minimum <= value && value <= rule.maximum;
    case "null":
      return value === null;
    case "array":
      return (
        Array.isArray(value) &&
        rule.minItems <= value.length &&
        value.length <= rule.maxItems &&
        value.every((item) => matches(rule.items, item))
      );
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      const fields = Object.entries(rule.properties);
      return (
        fields.length === Object.keys(value).length &&
        fields.every(([key, child]) => Object.hasOwn(value, key) && matches(child, value[key]))
      );
    }
    default:
      throw new Error("unsupported schema rule");
  }
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key])]),
  );
}

export function decode(wire) {
  if (wire.length > MAX_FRAME_BYTES) throw new RangeError("invalid_frame");
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(wire);
  const value = JSON.parse(source);
  if (!matches(schema, value) || JSON.stringify(sorted(value)) + "\n" !== source) {
    throw new RangeError("invalid_frame");
  }
  return value;
}

export function encode(value) {
  const wire = new TextEncoder().encode(JSON.stringify(sorted(value)) + "\n");
  decode(wire);
  return wire;
}
