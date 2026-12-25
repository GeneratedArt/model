import { isIPv4, isIPv6 } from "node:net";
import { type Json, type JsonObject, isObject, text } from "./json.ts";

// What the provider accepts as a value. A mock that stores anything would hide a wrong request.

const oneOf =
  (...known: readonly string[]) =>
  (value: Json): boolean =>
    typeof value === "string" && known.includes(value);
const whole = (value: Json | undefined, least: number, most: number): boolean =>
  Number.isInteger(value) && Number(value) >= least && Number(value) <= most;
const onOff = oneOf("on", "off");

const isTransportSecurity = (value: Json): boolean => {
  const inside = isObject(value) ? value["strict_transport_security"] : undefined;
  const flags = ["enabled", "include_subdomains", "nosniff", "preload"];
  return (
    isObject(value) &&
    Object.keys(value).length === 1 &&
    isObject(inside) &&
    Object.entries(inside).every(([key, one]) =>
      key === "max_age"
        ? whole(one, 0, Number.MAX_SAFE_INTEGER)
        : flags.includes(key) && typeof one === "boolean",
    )
  );
};

const SETTINGS: Readonly<Record<string, (value: Json) => boolean>> = {
  ssl: oneOf("off", "flexible", "full", "strict", "origin_pull"),
  always_use_https: onOff,
  min_tls_version: oneOf("1.0", "1.1", "1.2", "1.3"),
  tls_1_3: oneOf("on", "off", "zrt"),
  automatic_https_rewrites: onOff,
  opportunistic_encryption: onOff,
  security_header: isTransportSecurity,
  security_level: oneOf("off", "essentially_off", "low", "medium", "high", "under_attack"),
  browser_cache_ttl: (value) => whole(value, 0, 31_536_000),
};
export const isSettingValue = (id: string, value: Json): boolean => SETTINGS[id]?.(value) === true;

const HOST = /^(?=.{1,254}$)(?:[\p{L}\d_*-]{1,63}\.)+[\p{L}\d-]{1,63}\.?$/u;
/** Of these types a name has only one kind: addresses, or one alias, or name servers. */
const FAMILY: Readonly<Record<string, string>> = { A: "ip", AAAA: "ip", CNAME: "alias", NS: "ns" };

/** Why a DNS record cannot stand beside the others, or null. */
export function recordProblem(
  record: JsonObject,
  others: readonly JsonObject[],
  zone: string,
): "outside" | "content" | "identical" | "conflict" | null {
  const { type, name, content } = record;
  if (typeof name !== "string" || typeof content !== "string") return "content";
  if (name !== zone && !name.endsWith(`.${zone}`)) return "outside";
  const isContent =
    type === "A"
      ? isIPv4(content)
      : type === "AAAA"
        ? isIPv6(content)
        : ["CNAME", "NS", "MX"].includes(String(text(record, "type")))
          ? HOST.test(content)
          : true;
  if (!isContent || (type === "MX" && !whole(record["priority"], 0, 65_535))) return "content";
  const same = others.filter((other) => other["name"] === name);
  if (same.some((other) => other["type"] === type && other["content"] === content)) {
    return "identical";
  }
  const family = FAMILY[text(record, "type") ?? ""];
  const clashes = same.some((other) => {
    // A name that is handed to other name servers holds nothing else.
    if ((type === "NS") !== (other["type"] === "NS")) return true;
    const theirs = FAMILY[text(other, "type") ?? ""];
    return (
      family !== undefined &&
      theirs !== undefined &&
      (theirs !== family || (family === "alias" && theirs === "alias"))
    );
  });
  return clashes ? "conflict" : null;
}

export const isBucket = ({ name, locationHint, storageClass }: JsonObject): boolean =>
  typeof name === "string" &&
  // The guide says 63. The schema would allow 64, and the stricter one is safe.
  /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(name) &&
  (locationHint === undefined ||
    oneOf("apac", "eeur", "enam", "weur", "wnam", "oc")(locationHint)) &&
  (storageClass === undefined || oneOf("Standard", "InfrequentAccess")(storageClass));

const QUEUE: Readonly<Record<string, (value: Json) => boolean>> = {
  delivery_delay: (value) => whole(value, 0, 86_400),
  delivery_paused: (value) => typeof value === "boolean",
  message_retention_period: (value) => whole(value, 60, 1_209_600),
};
export const isQueueSettings = (settings: Json | undefined): boolean =>
  settings === undefined ||
  (isObject(settings) &&
    Object.entries(settings).every(([key, value]) => QUEUE[key]?.(value) === true));

/** One version with everything, or two that share it. */
export const isSplit = (split: readonly Json[]): boolean => {
  const shares = split.map((one) =>
    isObject(one) && typeof one["percentage"] === "number" ? one["percentage"] : Number.NaN,
  );
  return (
    (shares.length === 1 || shares.length === 2) &&
    shares.every((share) => share >= 0.01 && share <= 100) &&
    Math.abs(shares.reduce((sum, share) => sum + share, 0) - 100) < 1e-9 &&
    new Set(split.map((one) => text(one, "version_id"))).size === split.length
  );
};
