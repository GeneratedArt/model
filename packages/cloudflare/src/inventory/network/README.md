# DNS, TLS, WAF, Access, API Shield and Zero Trust

For [#81](https://github.com/GeneratedArt/model/issues/81). Shared rules, errors and limits are in the [graph README](../graph/README.md).

| Tool                        | Operations                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `list_dns_records`          | `dns.records.list`                                                                         |
| `inspect_dns_record`        | `dns.records.get`                                                                          |
| `inspect_tls_configuration` | `zones.settings.get`                                                                       |
| `inspect_waf_rules`         | `rulesets.zone.list`, `rulesets.zone.get`, `rulesets.account.list`, `rulesets.account.get` |
| `inspect_access_policies`   | `access.apps.list`, `access.policies.list`                                                 |
| `inspect_api_security`      | `api_shield.configuration.get`, `api_shield.operations.list`                               |
| `inspect_zero_trust`        | `gateway.rules.list`                                                                       |

- Never returned: the content of any DNS record, rule expressions and descriptions, who an Access policy names, header and cookie names, Gateway conditions. Only their kinds or counts are.
- Each TLS setting needs its own grant: kind `zone_setting`, with the provider's name for the setting as ID, such as `ssl`. The alias is free. The same goes for each ruleset, with kind `ruleset`.
- A phase is `absent` only if the list of rulesets was read to its end, and `empty` only if its ruleset was read. Otherwise it is `unknown` and the answer is `partial`. None of the four states says that a zone is protected.
- API paths get one spelling, with IDs and variables as `{id}`. A path with `..`, an escape or a query is refused.

```bash
node --test "packages/cloudflare/test/inventory/network/*.test.ts"
```
