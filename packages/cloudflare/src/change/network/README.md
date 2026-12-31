# Network and security changes

Plans for DNS records, Worker routes and domains, zone settings, firewall rules, Access policies and API Shield, for [#89](https://github.com/GeneratedArt/model/issues/89). They run through the [planner](../planner/README.md), against a fixture provider only.

```ts
const planner = new ChangePlanner({ kinds: networkKinds(policy), ... });
await planner.plan(context, { changeKind: "dns.record", target, desiredSpec: { pointsTo: "spare", ttl: 1, proxied: true }, ... });
```

A request picks aliases from a `NetworkPolicy` that a maintainer reviews like code. It cannot bring a hostname, an address, a person or a firewall expression, and a plan contains none of them except the reviewed expression. Every change is `HIGH`, so an owner approves it.

A plan names each policy entry it uses together with a salted digest of what the entry says. If somebody edits the entry after the approval, nothing is sent, and the change needs a new plan. The digest covers the zone and the account of an entry too. An undo that needs an edited entry, such as the former target of a record, stops with `stale_state` in the same way; put the entry back or plan a new change. `valuesOf(policy, plan)` shows an approver what the aliases stand for, and refuses if they no longer stand for the same. Show it only to people who may see the policy.

| Change              | Wanted                          | Undo                                  |
| ------------------- | ------------------------------- | ------------------------------------- |
| `dns.record`        | `{ pointsTo, ttl, proxied }`    | The former record. A new one stays    |
| `worker.route`      | `{ worker, version? }`          | The former Worker. A new route stays  |
| `worker.domain`     | `{ worker, version? }`          | The former Worker. A new domain stays |
| `zone.setting`      | `{ value }`                     | The former value                      |
| `waf.rule`          | `{ rule }`                      | None. The rule stays                  |
| `access.policy`     | `{ include, exclude, require }` | The former policy                     |
| `api.configuration` | `{ identifiers }`               | The former identifiers                |

A route or domain names a Worker, and the provider has no way to name a version in it. With `version`, the alias of one, the change is planned and sent only while that version has all traffic of the Worker. Without it the plan says that any version may answer. A later deployment changes what answers in both cases.

## Never wider

A plan cannot let anybody else in. It is refused if it

- turns the proxy of a DNS record off, which would publish the origin's address;
- weakens a TLS or HTTPS setting. The values are ordered from weak to strict, and only five settings are known;
- adds somebody to an Access policy, or drops an exclusion or a requirement;
- stops watching a session identifier;
- changes, turns off or removes a firewall rule. Rules are only added, with an operation that leaves the others alone.

**Only a recovery goes back to a weaker state, and only to the one that was there.** It needs its own approval.

## What stops a plan

- The present state has something that the policy has no alias for, or that a replacement would lose, such as an Access session length. It could not be restored.
- DNS: a CNAME would share its name, the name has several records of one type or is delegated, or a Worker route needs the proxy.
- Routes and domains: the Worker was never deployed, the route's name has no proxied record, or the domain's name is in use.
- The provider's ID is not the one that the grant means by the alias.
- Somebody else changed the firewall rules, before the change or at the same moment. The version and the number of rules must both grow by one.

What a plan found around its target is checked again before the approval is used and right before the change is sent: other records of the name, routes that need the proxy, the deployed Worker, the proxied record of a route, and a free name for a domain. A recovery is not checked like that. It only goes back.

Two aliases cannot have the same value, because reading back could not tell them apart. A record without the proxy is only planned for a name that has none now, and the plan says that its target becomes visible. Names have no wildcards. Targets must be public addresses. `NS`, `MX` and `CAA` records are not planned.

## Not verified

Shapes of Worker routes and domains come from Cloudflare's documentation, because the published schema leaves them open. So does the assumption that adding a rule raises the ruleset's version by exactly one. If it does not, the outcome is not reported as a success.

A route or domain is tied to a deployed Worker, not to one version of it.

```bash
node --test "packages/cloudflare/test/change/network/*.test.ts"
```

If a zone response includes its identity, the hostname resolver checks it against the original granted zone before using its name in a DNS, route, or domain plan. A mismatched response supplies no target for a change.
