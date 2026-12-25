import { ALIAS_SCHEMA, ConnectorError, type Schema } from "../../core/contracts/index.ts";
import {
  call,
  closed,
  conflict,
  FOREIGN,
  impact,
  NOTHING,
  requireState,
  row,
  rows,
  zoneOf,
  type ChangeKind,
  type JsonObject,
  type Observer,
  type Row,
} from "../planner/index.ts";
import { AUDIENCE_FIELDS, byAlias, pinned, type NetworkPolicy } from "./policy.ts";

// Changes that decide who gets in. A plan can only make them stricter. A recovery may go back
// to the former, weaker state, because that is what was there.

const widening = (what: string) => new ConnectorError("policy_denied", `not planned: ${what}`);

/** Zone settings and their values from weakest to strictest. */
const SETTINGS: Readonly<Record<string, readonly string[]>> = {
  ssl: ["off", "flexible", "full", "strict"],
  min_tls_version: ["1.0", "1.1", "1.2", "1.3"],
  tls_1_3: ["off", "on"],
  always_use_https: ["off", "on"],
  automatic_https_rewrites: ["off", "on"],
};
const SETTING_NOTES: Readonly<Record<string, string>> = {
  ssl: "visitors get errors if an origin has no certificate that fits the new mode",
  min_tls_version: "clients that only know older versions cannot connect any more",
};

const setting: Observer = async (reader, target) => {
  const { id, value } = row(await reader.read("zones.settings.get", target));
  if (typeof id !== "string" || !Object.hasOwn(SETTINGS, id)) {
    throw conflict("this setting is not one that can be planned");
  }
  return { state: { setting: id, value: typeof value === "string" ? value : FOREIGN } };
};

const zoneSetting: ChangeKind<{ value: string }> = {
  ...{ kind: "zone.setting", targetKind: "zone_setting", baseline: "setting" },
  observers: { setting },
  spec: closed({ value: { enum: [...new Set(Object.values(SETTINGS).flat())] } }),
  plan({ target, spec: { value }, before }) {
    const old = requireState(before) as { setting: string; value: string };
    const scale = SETTINGS[old.setting] ?? [];
    if (!scale.includes(value)) {
      throw new ConnectorError("invalid_request", "the setting does not have this value");
    }
    if (!scale.includes(old.value)) throw conflict("the present value could not be restored");
    if (value === old.value) return Promise.resolve(NOTHING);
    if (scale.indexOf(value) < scale.indexOf(old.value)) throw widening("a weaker setting");
    const set = (to: string) => {
      const expected = { setting: old.setting, value: to };
      const summary = `${old.setting}: ${to}`;
      return call("zones.settings.update", target, { value: to }, "setting", expected, summary);
    };
    const note = SETTING_NOTES[old.setting];
    return Promise.resolve({
      steps: [
        {
          ...{ id: "set", ...set(value), recoverability: "reversible" },
          recovery: {
            ...set(old.value),
            notes: ["it applies to every name of the zone", "the zone gets weaker again"],
          },
        },
      ],
      impact: impact([
        "it applies to every name of the zone",
        ...(note === undefined ? [] : [note]),
      ]),
      recoveryLimits: ["a recovery makes the zone as weak as it was"],
    });
  },
};

/** Adds one reviewed rule at the end of the zone's own firewall rules. */
function wafKind(policy: NetworkPolicy): ChangeKind {
  const observe: Observer = async (reader, target) => {
    const ruleset = row(await reader.read("rulesets.zone.get", target));
    const present = rows(ruleset["rules"] ?? []);
    const found = policy.wafRules.flatMap((rule) => {
      const own = present.filter(({ ref }) => ref === `ga-${rule.alias}`);
      if (own.length > 1) throw conflict("a rule is there twice");
      return own.map(({ action, expression, enabled }) => {
        const isReviewed = action === rule.action && expression === rule.expression;
        return [rule.alias, { isReviewed, enabled: enabled !== false }] as const;
      });
    });
    return {
      state: {
        isCustomFirewall:
          ruleset["kind"] === "zone" && ruleset["phase"] === "http_request_firewall_custom",
        version: Number(ruleset["version"]),
        count: present.length,
        // A rule that was edited after the approval is another rule, so the plan is stale.
        policy: policy.wafRules.map((entry) => pinned(policy, { use: "rule", entry })),
        rules: Object.fromEntries(found),
      },
    };
  };
  const kind: ChangeKind<{ rule: string }> = {
    ...{ kind: "waf.rule", targetKind: "ruleset", baseline: "ruleset" },
    observers: { ruleset: observe },
    spec: closed({ rule: ALIAS_SCHEMA }),
    screen({ spec }) {
      if (spec !== null) byAlias(policy.wafRules, spec.rule);
    },
    plan({ target, spec: { rule: alias }, before }) {
      const { action, expression, description } = byAlias(policy.wafRules, alias);
      const old = requireState(before) as {
        isCustomFirewall: boolean;
        version: number;
        count: number;
        rules: Record<string, { isReviewed: boolean; enabled: boolean }>;
      };
      if (!old.isCustomFirewall || !Number.isSafeInteger(old.version)) {
        throw conflict("this is not the zone's list of firewall rules");
      }
      const present = Object.hasOwn(old.rules, alias) ? old.rules[alias] : undefined;
      if (present?.isReviewed && present.enabled) return Promise.resolve(NOTHING);
      if (present !== undefined) throw conflict("the rule is there, but changed or turned off");
      const body = { ref: `ga-${alias}`, description, expression, action, enabled: true };
      // A second change at the same moment gives another version or number, and stops the plan.
      const expected = {
        ...{ version: old.version + 1, count: old.count + 1 },
        rules: { [alias]: { isReviewed: true, enabled: true } },
      };
      const summary = `${action}: ${alias}`;
      const step = call("rulesets.zone.rules.create", target, body, "ruleset", expected, summary);
      return Promise.resolve({
        steps: [{ id: "add_rule", ...step, recoverability: "forward_only", recovery: null }],
        impact: impact([
          `it runs after ${old.count} other rules, and one that skips the rest skips it too`,
          ...(action === "log" ? [] : ["visitors that match by mistake are turned away"]),
        ]),
        recoveryLimits: ["the rule stays; removing one is a change that weakens the firewall"],
      });
    },
  };
  return kind;
}

type Access = { include: string[]; exclude: string[]; require: string[]; precedence: number };
/** What else an answer may contain without being lost when the policy is replaced. */
const HARMLESS = ["id", "uid", "name", "created_at", "updated_at", "app_count", "reusable"];
const EMPTY = new Set(["null", "[]", "false", '""']);

/** Takes people out of an access policy, or asks more of them. */
function accessKind(policy: NetworkPolicy): ChangeKind {
  const describe = (selectors: unknown): string[] =>
    rows(selectors ?? [])
      .map((selector) => {
        const [type = "", ...others] = Object.keys(selector);
        if (others.length > 0 || !Object.hasOwn(AUDIENCE_FIELDS, type)) return FOREIGN;
        const value = row(selector[type])[AUDIENCE_FIELDS[type as keyof typeof AUDIENCE_FIELDS]];
        const found = policy.audiences.find((one) => one.type === type && one.value === value);
        return found?.alias ?? FOREIGN;
      })
      .sort();
  const observe: Observer = async (reader, target) => {
    const answer = row(await reader.read("access.policies.get", target));
    const { decision, include, exclude, require, precedence, ...others } = answer;
    const isPlain = Object.entries(others).every(
      ([key, value]) =>
        (HARMLESS.includes(key) && value !== true) || EMPTY.has(JSON.stringify(value)),
    );
    return {
      state: {
        // Something else would get lost, such as an approval step or a session length.
        isPlain: isPlain && decision === "allow" && typeof precedence === "number",
        precedence: typeof precedence === "number" ? precedence : 0,
        ...{ include: describe(include), exclude: describe(exclude), require: describe(require) },
      },
      outputs: {
        name: typeof others["name"] === "string" ? others["name"] : "",
        ...Object.fromEntries(
          policy.audiences.map((entry) => [
            pinned(policy, { use: "audience", entry }),
            entry.value,
          ]),
        ),
      },
    };
  };
  const aliases = (minItems: number): Schema => ({
    ...{ type: "array", items: ALIAS_SCHEMA, minItems, maxItems: 50, uniqueItems: true },
  });
  const kind: ChangeKind<Omit<Access, "precedence">> = {
    ...{ kind: "access.policy", targetKind: "access_policy", baseline: "policy" },
    observers: { policy: observe },
    spec: closed({ include: aliases(1), exclude: aliases(0), require: aliases(0) }),
    screen({ spec }) {
      if (spec === null) return;
      for (const alias of [...spec.include, ...spec.exclude, ...spec.require]) {
        byAlias(policy.audiences, alias);
      }
    },
    plan({ target, spec, before }) {
      const { isPlain, ...old } = requireState(before) as Access & { isPlain: boolean };
      const next: Access = {
        ...{ include: spec.include.toSorted(), exclude: spec.exclude.toSorted() },
        ...{ require: spec.require.toSorted(), precedence: old.precedence },
      };
      if (!isPlain || [...old.include, ...old.exclude, ...old.require].includes(FOREIGN)) {
        throw conflict("the present policy says something that could not be restored");
      }
      if (next.include.some((one) => !old.include.includes(one))) {
        throw widening("letting somebody else in");
      }
      if (old.exclude.some((one) => !next.exclude.includes(one))) {
        throw widening("no longer keeping somebody out");
      }
      if (old.require.some((one) => !next.require.includes(one))) {
        throw widening("no longer asking for something");
      }
      if (JSON.stringify(next) === JSON.stringify(sorted(old))) return Promise.resolve(NOTHING);

      const see = (output: string): JsonObject => ({ $see: "policy", of: { ...target }, output });
      const send = (to: Access, summary: string) => {
        const selectors = (list: readonly string[]) =>
          list.map((alias): JsonObject => {
            const entry = byAlias(policy.audiences, alias);
            const output = pinned(policy, { use: "audience", entry });
            return { [entry.type]: { [AUDIENCE_FIELDS[entry.type]]: see(output) } };
          });
        const body = {
          ...{ name: see("name"), decision: "allow", precedence: to.precedence },
          ...{ include: selectors(to.include), exclude: selectors(to.exclude) },
          require: selectors(to.require),
        };
        const expected = { isPlain: true, ...sorted(to) };
        return call("access.policies.update", target, body, "policy", expected, summary);
      };
      const recovery = {
        ...send(old, "the former policy"),
        notes: ["it lets everybody in again whom the change kept out"],
      };
      return Promise.resolve({
        steps: [
          {
            ...{ id: "restrict", ...send(next, "fewer people, or more conditions") },
            ...{ recoverability: "reversible", recovery },
          },
        ],
        impact: impact([
          "people who are inside stay so until their session ends",
          "other policies of the application can still let somebody in",
        ]),
        recoveryLimits: ["a recovery lets the same people in as before"],
      });
    },
  };
  return kind;
}

const sorted = ({ include, exclude, require, precedence }: Access): Access => ({
  ...{ include: include.toSorted(), exclude: exclude.toSorted(), require: require.toSorted() },
  precedence,
});

type Identifier = { type: string; name: string };
const NAME = "^[A-Za-z0-9_-]{1,64}$";
const byName = (list: readonly Identifier[]) =>
  list.toSorted((a, b) => (`${a.type} ${a.name}` < `${b.type} ${b.name}` ? -1 : 1));

const identifiers: Observer = async (reader, target) => {
  const answer = row(await reader.read("api_shield.configuration.get", zoneOf(target)));
  const list = rows(answer["auth_id_characteristics"] ?? []).map(({ type, name }: Row) => {
    const isKnown = (type === "header" || type === "cookie") && new RegExp(NAME).test(String(name));
    if (!isKnown) throw conflict("a present identifier could not be restored");
    return { type, name: String(name) };
  });
  return { state: { identifiers: byName(list) } };
};

/** Adds headers or cookies by which API Shield tells sessions apart. */
const apiConfiguration: ChangeKind<{ identifiers: Identifier[] }> = {
  ...{ kind: "api.configuration", targetKind: "api_shield", baseline: "identifiers" },
  observers: { identifiers },
  spec: closed({
    identifiers: {
      ...{ type: "array", minItems: 1, maxItems: 10, uniqueItems: true },
      items: closed({
        type: { enum: ["header", "cookie"] },
        name: { type: "string", pattern: NAME },
      }),
    },
  }),
  plan({ target, spec, before }) {
    const old = byName((requireState(before) as { identifiers: Identifier[] }).identifiers);
    const next = byName(spec.identifiers);
    const has = (list: readonly Identifier[], { type, name }: Identifier) =>
      list.some((one) => one.type === type && one.name === name);
    if (old.some((one) => !has(next, one))) throw widening("no longer watching an identifier");
    if (next.length === old.length) return Promise.resolve(NOTHING);
    const send = (to: Identifier[], summary: string) => {
      const body = { auth_id_characteristics: to.map(({ type, name }) => ({ type, name })) };
      const expected = { identifiers: to.map(({ type, name }) => ({ type, name })) };
      const operation = "api_shield.configuration.update";
      return call(operation, target, body, "identifiers", expected, summary);
    };
    return Promise.resolve({
      steps: [
        {
          ...{ id: "identify", ...send(next, `${next.length} session identifiers`) },
          recoverability: "reversible",
          recovery: {
            ...send(old, "the former identifiers"),
            notes: ["sessions are no longer told apart by what was added"],
          },
        },
      ],
      impact: impact(["limits for each session count differently from now on"]),
      recoveryLimits: ["what was counted so far is lost"],
    });
  },
};

export const securityKinds = (policy: NetworkPolicy): readonly ChangeKind[] => [
  ...([zoneSetting, apiConfiguration] as unknown as ChangeKind[]),
  wafKind(policy),
  accessKind(policy),
];
