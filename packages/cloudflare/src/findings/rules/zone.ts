import type { ResourceRef } from "../../core/contracts/index.ts";
import type { Item } from "../engine/index.ts";
import { type Answers, compare, type SecurityRule, single, zoneRule } from "./define.ts";
import { TLS_VERSIONS } from "./profile.ts";

const dns = zoneRule(
  "dns",
  {
    ...{ id: "cf.dns.approved_records", version: 1, family: "dns" },
    ...{ severity: "medium", confidence: "high", sections: ["dns_records"] },
    why: "A record outside the approved list can point visitors to something nobody maintains.",
  },
  (answers, required, { items, ref }) => {
    const seen = items("dns_records");
    const known = new Map(required.map((r) => [r.alias, r]));
    for (const { resource, fields } of seen) {
      const want = known.get(resource.alias);
      const { type, target, proxied } = fields;
      if (want === undefined) {
        const actual = { type, target, proxied };
        answers.fail(resource, "not_approved", { actual, expected: { approved: false } });
        continue;
      }
      for (const [name, is, should] of [
        ["type", type, want.type],
        ["target", target, want.target],
      ] as const) {
        const expected = { [name]: should };
        if (is === null) answers.unknown(resource, `${name}_differs`, expected);
        else if (is !== should) {
          const both = { actual: { [name]: is }, expected };
          answers.fail(resource, `${name}_differs`, both, { severity: "high" });
        }
      }
    }
    const present = new Set(seen.map((item) => item.resource.alias));
    for (const { alias } of required.filter((r) => !present.has(r.alias))) {
      const both = { actual: { present: false }, expected: { present: true } };
      const options = { severity: "low", basis: "list" } as const;
      answers.fail(ref("dns_record", alias), "missing", both, options);
    }
  },
);

const proxied = zoneRule(
  "dns",
  {
    ...{ id: "cf.dns.origin_exposed", version: 1, family: "dns" },
    ...{ severity: "high", confidence: "high", sections: ["dns_records"] },
    why: "Without the proxy the record shows the origin's address, and WAF and Access are bypassed.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("dns_records")) {
      const want = required.find((r) => r.alias === resource.alias);
      if (want?.proxied !== true) continue;
      const expected = { proxied: true };
      if (fields.proxied === null) answers.unknown(resource, "not_proxied", expected);
      else if (!fields.proxied) {
        answers.fail(resource, "not_proxied", { actual: { proxied: false }, expected });
      }
    }
  },
);

/** The one value of a zone setting. */
function setting(
  answers: Answers,
  items: readonly Item<"zone_settings">[],
  zone: ResourceRef,
  name: string,
  condition: string,
): { resource: ResourceRef; value: string } | null {
  const found = single(items, (item) => item.fields.setting === name);
  const value = found?.fields.value ?? null;
  if (found !== undefined && value !== null) return { resource: found.resource, value };
  answers.unknown(found?.resource ?? zone, condition);
  return null;
}
const settingRef = (name: string) => ({ kind: "zone_setting" as const, alias: name });

const SSL_MODES = ["off", "flexible", "full", "strict"];
const ssl = zoneRule(
  "ssl",
  {
    ...{ id: "cf.tls.ssl_mode", version: 1, family: "tls" },
    ...{ severity: "high", confidence: "high", sections: ["zone_settings"] },
    why: "Below `full`, traffic to the origin is not encrypted. Below `strict`, its certificate is not checked.",
  },
  (answers, required, { items, ref }) => {
    const { kind, alias } = settingRef("ssl");
    const name = "ssl_mode_too_weak";
    const got = setting(answers, items("zone_settings"), ref(kind, alias), "ssl", name);
    if (got === null) return;
    // Strict (SSL-Only Origin Pull) checks the certificate too.
    const value = got.value === "origin_pull" ? "strict" : got.value;
    const order = compare(SSL_MODES, value, required);
    if (order === null) answers.unknown(got.resource, name, { ssl: required });
    else if (order < 0) {
      const both = { actual: { ssl: got.value }, expected: { ssl: required } };
      answers.fail(got.resource, name, both, value === "full" ? { severity: "medium" } : {});
    }
  },
);

const minTls = zoneRule(
  "minTls",
  {
    ...{ id: "cf.tls.min_version", version: 1, family: "tls" },
    ...{ severity: "medium", confidence: "high", sections: ["zone_settings"] },
    why: "Old TLS versions have known weaknesses, and a client can be pushed down to them.",
  },
  (answers, required, { items, ref }) => {
    const { kind, alias } = settingRef("min_tls_version");
    const name = "min_tls_too_low";
    const got = setting(answers, items("zone_settings"), ref(kind, alias), alias, name);
    if (got === null) return;
    const expected = { min_tls_version: required };
    const order = compare(TLS_VERSIONS, got.value, required);
    if (order === null) answers.unknown(got.resource, name, expected);
    else if (order < 0) {
      answers.fail(got.resource, name, { actual: { min_tls_version: got.value }, expected });
    }
  },
);

const https = zoneRule(
  "httpsOnly",
  {
    ...{ id: "cf.tls.https_only", version: 1, family: "tls" },
    ...{ severity: "medium", confidence: "high", sections: ["zone_settings"] },
    why: "Without the redirect the first request of a visitor can be read and changed on the way.",
  },
  (answers, _, { items, ref }) => {
    const { kind, alias } = settingRef("always_use_https");
    const name = "http_allowed";
    const got = setting(answers, items("zone_settings"), ref(kind, alias), alias, name);
    if (got === null) return;
    const expected = { always_use_https: "on" };
    if (got.value === "off") {
      answers.fail(got.resource, name, { actual: { always_use_https: "off" }, expected });
    } else if (got.value !== "on") answers.unknown(got.resource, name, expected);
  },
);

/** `default` is the vendor's mix of actions, so it is not the same as blocking everything. */
const ACTIONS = ["log", "js_challenge", "challenge", "managed_challenge", "default", "block"];
const SKIPS = ["skip", "allow", "bypass"];

const waf = zoneRule(
  "waf",
  {
    ...{ id: "cf.waf.required_rulesets", version: 2, family: "waf" },
    ...{ severity: "high", confidence: "high", sections: ["waf_rules"] },
    why: "A required ruleset that is missing, switched off or only logging stops nothing.",
  },
  (answers, required, { items, ref }) => {
    const seen = items("waf_rules");
    for (const { alias, phase, action } of required.filter((r) => !SKIPS.includes(r.action))) {
      const target = ref("ruleset", alias);
      const expected = { phase, action, enabled: true };
      const found = seen.filter((i) => i.fields.ruleset === alias && i.fields.phase === phase);
      if (found.length === 0) {
        // One that cannot be read could be the one we are looking for.
        const isHidden = seen.some((i) => i.fields.ruleset === null || i.fields.phase === null);
        if (isHidden) answers.unknown(target, "ruleset_missing", expected);
        else {
          const both = { actual: { present: false }, expected };
          answers.fail(target, "ruleset_missing", both, { basis: "list" });
        }
        continue;
      }
      // A rule that skips others stops nothing itself.
      const isSkip = (i: Item<"waf_rules">) => SKIPS.includes(i.fields.action ?? "");
      const strongest = found
        .filter((i) => i.fields.enabled === true && i.fields.action !== null && !isSkip(i))
        .map((i) => String(i.fields.action))
        .sort((a, b) => ACTIONS.indexOf(b) - ACTIONS.indexOf(a))[0];
      const isDoubtful = found.some(
        (i) => !isSkip(i) && (i.fields.enabled === null || i.fields.action === null),
      );
      const order = strongest === undefined ? null : compare(ACTIONS, strongest, action);
      if (order !== null && order >= 0) continue;
      if (isDoubtful || (strongest !== undefined && order === null)) {
        answers.unknown(target, "ruleset_weaker", expected);
      } else if (strongest === undefined) {
        const skip = found.find((i) => isSkip(i) && i.fields.enabled !== false);
        const actual = skip === undefined ? { enabled: false } : { action: skip.fields.action };
        answers.fail(target, "ruleset_disabled", { actual, expected });
      } else {
        const both = { actual: { action: strongest }, expected };
        answers.fail(target, "ruleset_weaker", both, { severity: "medium" });
      }
    }
  },
);

const skips = zoneRule(
  "waf",
  {
    ...{ id: "cf.waf.unapproved_skip", version: 1, family: "waf" },
    ...{ severity: "high", confidence: "high", sections: ["waf_rules"] },
    why: "A rule that skips the others switches protection off for whatever it matches.",
  },
  (answers, required, { items }) => {
    const approved = required.filter((r) => SKIPS.includes(r.action));
    for (const { resource, fields } of items("waf_rules")) {
      const { ruleset, phase, action, enabled } = fields;
      if (enabled === false || (action !== null && !SKIPS.includes(action))) continue;
      const expected = { approved: false };
      if (action === null || enabled === null) {
        answers.unknown(resource, "unapproved_skip", expected);
      } else if (!approved.some((r) => r.alias === ruleset && r.phase === phase)) {
        const actual = { ruleset, phase, action };
        answers.fail(resource, "unapproved_skip", { actual, expected });
      }
    }
  },
);

/** Kinds that match everybody, so they limit nothing. */
const isOpen = (kind: string) => kind === "everyone";

const accessPublic = zoneRule(
  "access",
  {
    ...{ id: "cf.access.public", version: 1, family: "access" },
    ...{ severity: "critical", confidence: "high" },
    sections: ["access_apps", "access_policies"],
    why: "An application that should be restricted lets everybody in.",
  },
  (answers, required, { items, ref }) => {
    const apps = items("access_apps");
    for (const { app } of required) {
      const target = ref("access_app", app);
      const found = single(apps, (item) => item.resource.alias === app);
      const expected = { enabled: true };
      if (found === undefined) {
        const both = { actual: { present: false }, expected };
        answers.fail(target, "app_missing", both, { basis: "list" });
      } else if (found.fields.enabled === null) answers.unknown(target, "app_disabled", expected);
      else if (!found.fields.enabled) {
        answers.fail(target, "app_disabled", { actual: { enabled: false }, expected });
      }
    }
    for (const { resource, fields } of items("access_policies")) {
      const { app, decision, include } = fields;
      if (app !== null && !required.some((r) => r.app === app)) continue;
      if (decision === "deny") continue;
      const expected = { everyone: false };
      if (app === null || decision === null || include === null || fields.require === null) {
        answers.unknown(resource, "open_to_everyone", expected);
      } else if (include.some(isOpen) && fields.require.every(isOpen)) {
        const actual = { app, decision, include };
        answers.fail(resource, "open_to_everyone", { actual, expected });
      }
    }
  },
);

const accessIdentity = zoneRule(
  "access",
  {
    ...{ id: "cf.access.identity", version: 2, family: "access" },
    ...{ severity: "medium", confidence: "high", sections: ["access_policies"] },
    why: "A policy lets people in by a weaker proof than the project requires.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("access_policies")) {
      const { app, decision, include, require } = fields;
      if (decision === "deny") continue;
      if (app === null) answers.unknown(resource, "decision_not_approved");
      const want = required.find((r) => r.app === app);
      if (want === undefined) continue;
      if (decision === null) answers.unknown(resource, "decision_not_approved");
      else if (!want.decisions.includes(decision)) {
        const both = { actual: { app, decision }, expected: { decision: want.decisions } };
        answers.fail(resource, "decision_not_approved", both, { severity: "high" });
      }
      if (include === null) answers.unknown(resource, "include_not_approved");
      else {
        // If nothing else limits the policy, `everyone` is the subject of the rule above.
        const isAbove = require?.every(isOpen) === true;
        const extra = include.filter(
          (kind) => !want.include.includes(kind) && !(isAbove && isOpen(kind)),
        );
        if (extra.length > 0) {
          const both = { actual: { app, include: extra }, expected: { include: want.include } };
          answers.fail(resource, "include_not_approved", both);
        }
      }
      const expected = { require: want.require };
      if (require === null) {
        if (want.require.length > 0) answers.unknown(resource, "requirement_missing", expected);
      } else if (want.require.some((kind) => !require.includes(kind))) {
        answers.fail(resource, "requirement_missing", { actual: { app, require }, expected });
      }
    }
  },
);

const MITIGATIONS = ["none", "log", "block"];
const api = zoneRule(
  "api",
  {
    ...{ id: "cf.api.schema", version: 1, family: "api_shield" },
    ...{ severity: "medium", confidence: "high", sections: ["api_operations"] },
    why: "Requests that do not fit the endpoint's schema reach the application.",
  },
  (answers, required, { items, ref }) => {
    const seen = items("api_operations");
    for (const { endpoint, mitigation } of required) {
      const target = ref("api_shield", endpoint);
      const found = single(seen, (item) => item.resource.alias === endpoint);
      const expected = { schema: true, mitigation };
      if (found === undefined) {
        const both = { actual: { present: false }, expected };
        answers.fail(target, "endpoint_missing", both, { basis: "list" });
        continue;
      }
      const { schema, mitigation: is } = found.fields;
      if (schema === null) answers.unknown(target, "schema_missing", expected);
      else if (!schema) {
        answers.fail(target, "schema_missing", { actual: { schema: false }, expected });
        continue;
      }
      const order = is === null ? null : compare(MITIGATIONS, is, mitigation);
      if (order === null) answers.unknown(target, "schema_not_enforced", expected);
      else if (order < 0) {
        answers.fail(target, "schema_not_enforced", { actual: { mitigation: is }, expected });
      }
    }
  },
);

export const ZONE_RULES: readonly SecurityRule[] = [
  ...[dns, proxied, ssl, minTls, https, waf, skips, accessPublic, accessIdentity, api],
];
