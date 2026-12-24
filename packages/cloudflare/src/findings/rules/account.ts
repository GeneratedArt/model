import { NOT_GRANTED, SEVERITIES } from "../engine/index.ts";
import { accountRule, compare, type SecurityRule } from "./define.ts";
import { TLS_VERSIONS } from "./profile.ts";

const bucketUrl = accountRule(
  "buckets",
  {
    ...{ id: "cf.r2.public_bucket", version: 1, family: "storage" },
    ...{ severity: "high", confidence: "high", sections: ["r2_buckets"] },
    why: "The bucket's public r2.dev address serves its objects without WAF, Access or cache.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("r2_buckets")) {
      if (required.some((r) => r.alias === resource.alias && r.managedDomain)) continue;
      const expected = { managedDomain: false };
      if (fields.managedDomain === null) answers.unknown(resource, "public_address", expected);
      else if (fields.managedDomain) {
        answers.fail(resource, "public_address", { actual: { managedDomain: true }, expected });
      }
    }
  },
);

const bucketDomains = accountRule(
  "buckets",
  {
    ...{ id: "cf.r2.custom_domain", version: 1, family: "storage" },
    ...{ severity: "high", confidence: "high", sections: ["r2_domains"] },
    why: "A custom domain makes every object of the bucket public to whoever knows its key.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("r2_domains")) {
      const { domain, enabled, minTls } = fields;
      if (enabled === false) continue;
      const want = required.find((r) => r.alias === resource.alias);
      const name = domain ?? "unnamed";
      const expected = { domains: want?.domains ?? [] };
      if (domain === null || enabled === null) {
        answers.unknown(resource, `domain_${name}_not_approved`, expected);
        continue;
      }
      if (want?.domains.includes(domain) !== true) {
        const both = { actual: { domain }, expected };
        answers.fail(resource, `domain_${name}_not_approved`, both);
        continue;
      }
      const condition = `domain_${name}_min_tls`;
      const order = minTls === null ? null : compare(TLS_VERSIONS, minTls, want.minTls);
      if (order === null) answers.unknown(resource, condition, { minTls: want.minTls });
      else if (order < 0) {
        const both = { actual: { minTls }, expected: { minTls: want.minTls } };
        answers.fail(resource, condition, both, { severity: "medium" });
      }
    }
  },
);

const devUrl = accountRule(
  "workers",
  {
    ...{ id: "cf.worker.dev_url", version: 1, family: "workers" },
    ...{ severity: "medium", confidence: "high", sections: ["workers"] },
    why: "The workers.dev address reaches the Worker around the zone's WAF and Access.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("workers")) {
      if (required.some((r) => r.alias === resource.alias && r.devUrl)) continue;
      const expected = { devUrl: false };
      if (fields.devUrl === null) answers.unknown(resource, "dev_url_enabled", expected);
      else if (fields.devUrl) {
        answers.fail(resource, "dev_url_enabled", { actual: { devUrl: true }, expected });
      }
    }
  },
);

const SECRET_KINDS = ["secret_text", "secrets_store_secret"];
const secrets = accountRule(
  "workers",
  {
    ...{ id: "cf.worker.secret_in_config", version: 1, family: "workers" },
    ...{ severity: "critical", confidence: "high", sections: ["worker_bindings"] },
    why: "Everybody who may read the Worker's settings can read a value that should be secret.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("worker_bindings")) {
      const names = required.find((r) => r.alias === resource.alias)?.secrets ?? [];
      const { name, kind } = fields;
      if (names.length === 0 || (name !== null && !names.includes(name))) continue;
      const condition = `secret_${name ?? "unnamed"}_not_secret`;
      const expected = { kind: SECRET_KINDS };
      // A secret kind is fine under any name.
      if (kind !== null && SECRET_KINDS.includes(kind)) continue;
      if (name === null || kind === null) answers.unknown(resource, condition, expected);
      else answers.fail(resource, condition, { actual: { name, kind }, expected });
    }
  },
);

/** Kinds that point at nothing outside the Worker. Any other kind, also a new one, may. */
const PLAIN = [
  ...["plain_text", "json", "secret_text", "secret_key", "wasm_module", "text_blob", "data_blob"],
  ...["ai", "browser", "images", "assets", "version_metadata", "ratelimit", "worker_loader"],
  // Its store belongs to the account. The rule about secrets looks at it.
  "secrets_store_secret",
];
const isolation = accountRule(
  "workers",
  {
    ...{ id: "cf.worker.isolation", version: 2, family: "workers" },
    ...{ severity: "high", confidence: "high", sections: ["worker_bindings"] },
    why: "The Worker can reach data of another project or environment.",
  },
  (answers, required, { items }) => {
    for (const { resource, fields } of items("worker_bindings")) {
      const { name, kind, target } = fields;
      const want = required
        .find((r) => r.alias === resource.alias)
        ?.bindings.find((b) => b.name === name);
      const label = name ?? "unnamed";
      const expected = { target: want?.target ?? null };
      if (target === NOT_GRANTED) {
        const both = { actual: { kind, target }, expected };
        answers.fail(resource, `binding_${label}_leaves_project`, both);
      } else if (kind !== null && PLAIN.includes(kind)) continue;
      else if (target === null) {
        answers.unknown(resource, `binding_${label}_leaves_project`, expected);
      } else if (want !== undefined && want.target !== null && target !== want.target) {
        const both = { actual: { kind, target }, expected };
        answers.fail(resource, `binding_${label}_other_target`, both);
      }
    }
  },
);

const bindings = accountRule(
  "workers",
  {
    ...{ id: "cf.worker.approved_bindings", version: 1, family: "workers" },
    ...{ severity: "medium", confidence: "high", sections: ["worker_bindings"] },
    why: "The Worker can use more than was approved, or lacks something it needs.",
  },
  (answers, required, { items, ref }) => {
    const seen = items("worker_bindings");
    for (const worker of required) {
      const target = ref("worker", worker.alias);
      const own = seen.filter((item) => item.resource.alias === worker.alias);
      const known = new Map(worker.bindings.map((b) => [b.name, b.kind]));
      for (const { fields } of own) {
        const { name, kind } = fields;
        // How a declared secret is bound is the subject of another rule.
        if (name !== null && worker.secrets.includes(name)) continue;
        const condition = `binding_${name ?? "unnamed"}_not_approved`;
        const should = name === null ? undefined : known.get(name);
        const expected = { kind: should ?? null };
        if (name === null || (should !== undefined && kind === null)) {
          answers.unknown(target, condition, expected);
        } else if (kind !== should) {
          answers.fail(target, condition, { actual: { name, kind }, expected });
        }
      }
      const present = new Set(own.map((item) => item.fields.name));
      for (const name of [...worker.secrets, ...known.keys()]) {
        if (present.has(name)) continue;
        const expected = { present: true };
        if (present.has(null)) answers.unknown(target, `binding_${name}_missing`, expected);
        else {
          const both = { actual: { present: false }, expected };
          const options = { severity: "low", basis: "list" } as const;
          answers.fail(target, `binding_${name}_missing`, both, options);
        }
      }
    }
  },
);

const advisories = accountRule(
  "dependencies",
  {
    ...{ id: "cf.deps.known_advisory", version: 2, family: "dependencies" },
    ...{ severity: "high", confidence: "medium", sections: ["dependencies", "advisories"] },
    why: "An installed version is named by an advisory. Whether the affected code runs is not known.",
  },
  (answers, _, { items }) => {
    const known = items("advisories");
    for (const { resource, fields } of items("dependencies")) {
      const { package: name, version } = fields;
      if (name === null) {
        answers.unknown(resource, "package_unreadable");
        continue;
      }
      for (const { fields: advisory } of known) {
        if (advisory.package !== null && advisory.package !== name) continue;
        const { advisory: id, versions } = advisory;
        const condition = `${id ?? "unnamed"}_in_${name.replaceAll(/[^A-Za-z0-9_.-]/g, "_")}`;
        if ([advisory.package, id, version, versions].includes(null)) {
          answers.unknown(resource, condition, { package: name });
        } else if (version !== null && versions?.includes(version) === true) {
          const word = advisory.severity?.toLowerCase();
          const severity = SEVERITIES.find((s) => s === (word === "moderate" ? "medium" : word));
          const both = {
            actual: { package: name, version, advisory: id },
            expected: { affected: false },
          };
          answers.fail(resource, condition, both, severity === undefined ? {} : { severity });
        }
      }
    }
  },
);

export const ACCOUNT_RULES: readonly SecurityRule[] = [
  ...[bucketUrl, bucketDomains, devUrl, secrets, isolation, bindings, advisories],
];
