# Security rules

Seventeen checks of DNS, TLS, WAF, Access, API Shield, storage, Workers and dependencies, for [#91](https://github.com/GeneratedArt/model/issues/91). They compare a [snapshot](../engine/README.md) with a `SecurityProfile`: what the owner of a project requires. A requirement of `null` checks nothing, and neither does a zone or account that the profile does not name. The report's coverage says so.

```ts
import { applyExceptions, parseProfile, RULES } from "@generatedart/cloudflare/findings/rules";
```

[`profile.ts`](profile.ts) has the exact shape. `RULES.version` is a digest over all rules. A profile can change the severity of a rule, with an owner and a reason, and the rule's own severity stays visible.

## What each rule finds

Fields are those of [`SECTIONS`](../engine/snapshot.ts). A field that decides and is null gives the same condition with the result `unknown`. If a setting, an application or an endpoint is there twice with different values, all its fields count as null. "List" conditions are `unknown` when the section is `partial`.

| Rule and condition                | Fails when                                                                                                                             | Severity             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| **`cf.dns.approved_records`**     |                                                                                                                                        |                      |
| `not_approved`                    | the record's alias is not in the profile                                                                                               | medium               |
| `type_differs`, `target_differs`  | the record's type or target is not the approved one                                                                                    | high                 |
| `missing` (list)                  | an approved record is not there                                                                                                        | low                  |
| **`cf.dns.origin_exposed`**       |                                                                                                                                        |                      |
| `not_proxied`                     | the profile wants the record proxied and it is not                                                                                     | high                 |
| **`cf.tls.ssl_mode`**             |                                                                                                                                        |                      |
| `ssl_mode_too_weak`               | the mode is below the required one: `off` < `flexible` < `full` < `strict` = `origin_pull`                                             | high, `full`: medium |
| **`cf.tls.min_version`**          |                                                                                                                                        |                      |
| `min_tls_too_low`                 | `min_tls_version` is below the required one                                                                                            | medium               |
| **`cf.tls.https_only`**           |                                                                                                                                        |                      |
| `http_allowed`                    | `always_use_https` is `off`                                                                                                            | medium               |
| **`cf.waf.required_rulesets`**    | about rulesets whose required action is not a skip                                                                                     |                      |
| `ruleset_missing` (list)          | nothing with that ruleset and phase is there                                                                                           | high                 |
| `ruleset_disabled`                | it is there, and every copy is disabled or only skips                                                                                  | high                 |
| `ruleset_weaker`                  | the strongest enabled copy is weaker than required: `log` < `js_challenge` < `challenge` < `managed_challenge` < `default` < `block`   | medium               |
| **`cf.waf.unapproved_skip`**      |                                                                                                                                        |                      |
| `unapproved_skip`                 | an enabled rule does `skip`, `allow` or `bypass`, and the profile has no such entry with its ruleset and phase                         | high                 |
| **`cf.access.public`**            |                                                                                                                                        |                      |
| `app_missing` (list)              | a required application is not there                                                                                                    | critical             |
| `app_disabled`                    | it is switched off                                                                                                                     | critical             |
| `open_to_everyone`                | a policy of a required application, other than `deny`, includes `everyone` and requires nothing else                                   | critical             |
| **`cf.access.identity`**          | about policies of required applications, other than `deny`. An unreadable application gives an unknown `decision_not_approved`         |                      |
| `decision_not_approved`           | the decision is not in the profile's `decisions`                                                                                       | high                 |
| `include_not_approved`            | it lets in by a kind that is not in the profile's `include`. `everyone` belongs to the rule above, if the policy requires nothing else | medium               |
| `requirement_missing`             | a kind of the profile's `require` is not required                                                                                      | medium               |
| **`cf.api.schema`**               |                                                                                                                                        |                      |
| `endpoint_missing` (list)         | a required endpoint is not saved                                                                                                       | medium               |
| `schema_missing`                  | it has no schema. Its action is not judged then                                                                                        | medium               |
| `schema_not_enforced`             | the action is weaker than required: `none` < `log` < `block`                                                                           | medium               |
| **`cf.r2.public_bucket`**         |                                                                                                                                        |                      |
| `public_address`                  | the r2.dev address is on and the profile does not allow it. Buckets the profile does not list count as private                         | high                 |
| **`cf.r2.custom_domain`**         | about enabled domains. `<d>` is the domain's alias, or `unnamed`                                                                       |                      |
| `domain_<d>_not_approved`         | the profile does not list this domain for this bucket                                                                                  | high                 |
| `domain_<d>_min_tls`              | an approved domain accepts an older TLS version than allowed                                                                           | medium               |
| **`cf.worker.dev_url`**           |                                                                                                                                        |                      |
| `dev_url_enabled`                 | the workers.dev address is on and the profile does not allow it, also for a Worker it does not list                                    | medium               |
| **`cf.worker.secret_in_config`**  |                                                                                                                                        |                      |
| `secret_<name>_not_secret`        | a name under `secrets` is bound as another kind than `secret_text` or `secrets_store_secret`                                           | critical             |
| **`cf.worker.isolation`**         | about bindings that point at something, of any Worker                                                                                  |                      |
| `binding_<name>_leaves_project`   | the target is `not_granted`, whatever the kind. A target that is null is unknown, except for kinds that point at nothing               | high                 |
| `binding_<name>_other_target`     | the target is not the one in the profile                                                                                               | high                 |
| **`cf.worker.approved_bindings`** | about Workers in the profile                                                                                                           |                      |
| `binding_<name>_not_approved`     | the binding is not in the profile, or has another kind. Names under `secrets` belong to the rule above                                 | medium               |
| `binding_<name>_missing` (list)   | an approved binding or secret is not there                                                                                             | low                  |
| **`cf.deps.known_advisory`**      |                                                                                                                                        |                      |
| `<advisory>_in_<package>`         | the installed version is exactly one of the advisory's versions. Characters other than letters, digits, `_`, `.` and `-` become `_`    | the advisory's       |

Every rule that lacks a section gives one `unknown` finding `not_observed` for the zone or account. So does a partial section, next to what was found in it. "Not in your plan" is `not_entitled`, which is unknown and not fine.

An advisory of severity `moderate` counts as medium, and one with an unknown word as high.

An exception in the profile accepts one condition of one resource **with exactly the values it names** in `actual`. If several items break the same rule, each needs its own, and two that look the same need it twice. It needs an owner, a reason code, evidence and an end within 180 days. When the profile drops it, the finding opens again.

## Evidence

`cases.ts` in the tests has 145 labelled configurations. 25 of them are harmless changes that must find nothing. All expected findings are found and nothing else.

**The person who wrote the rules also wrote these labels**, so this shows that the rules do what this file says, not that they are right.

A historical Session 06 review at `030589c` reported 145 cases, 86 of 87 weaknesses found and zero cases with a false positive. The current scorecard lacks a pinned independent label manifest. Treat the historical result as unverified on this revision and retire the historical cohort from future qualification.

For private qualification, the evidence host supplies `qualifyPrivateDetections` a separately reviewed pin containing the project key, label-author identity, full fixture revision and digest. The file is owner-only and outside Git. Its JSON has exactly six keys, `schemaVersion` (1), `projectKey`, `revision`, `author`, `ruleSet` (the current `RULES.version`) and `cases` (unique `{ id, rules }` entries, with an empty list for a clean case). Freeze the digest with `structuredDigest("cloudflare/security-labels/v1", manifest)` before running the detector. The trusted host supplies the public development IDs and verifies the independence of the author and the lineage of the fixtures. A private score publishes aggregate counts only.

The existing [benchmark scorer](../../qualification/bench/README.md) requires at least 100 independently labelled cases, recall of at least 95% and false positives in at most 5% of cases. Missing results keep a gate unresolved. An all-clean cohort cannot establish recall. The package tests use generated files to exercise the reader and gates, along with the public development cases. Independent labels for the current scorecard remain pending.

## Limits

- There is no guess from names, for example that `TOKEN` looks like a secret. Only what the profile declares is a secret.
- Not checked: DNSSEC, HSTS, cipher suites, certificates, rate limits, Zero Trust gateway rules, permissions of tokens, bucket CORS and lifecycle.
- WAF rules are judged by phase and action. What an expression matches is not analysed, so an approved ruleset with a much narrower filter passes.
- Access policies are judged by kinds of identity, not by who is in a group.
- An advisory counts only with an exact version. The rule does not know version ranges or whether the affected code runs.
- The setting names and values follow Cloudflare's documentation. No answer of a real account was compared.

References: [SSL modes](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/), [minimum TLS version](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/minimum-tls/), [WAF](https://developers.cloudflare.com/waf/managed-rules/), [Access policies](https://developers.cloudflare.com/cloudflare-one/policies/access/), [schema validation](https://developers.cloudflare.com/api-shield/security/schema-validation/), [public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/), [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).
