# Security findings

Compares a stored snapshot of a project's configuration with what the project requires, for [#84](https://github.com/GeneratedArt/model/issues/84). It is defensive and local: it probes nothing, reads nothing from the provider and changes nothing.

```ts
const snapshot = parseSnapshot(value);
const report = evaluate(snapshot, profile, RULES, now);
findings = applyExceptions(advance(findings, report), profile, now);
```

`FindingsService` offers `evaluate` and `inspect` to the tool registry. It asks policy before and after the work, takes snapshots by digest only, and shows a caller what it was granted. A grant for a zone or account shows findings about its settings, but not about a Worker, bucket, record, ruleset, Access application or endpoint in it: each needs a grant of its own. If something is left out, the answer is `partial` with `resources outside the grant`. That includes a required item that does not exist and so has no grant. The host sees every finding in its store.

## The snapshot

[`snapshot.ts`](snapshot.ts) lists the sections and their fields. An adapter reduces the provider's answers to them, with aliases in place of names, addresses and IDs.

| Rule                                                | Effect                                                                                        |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A wrong structure is refused                        | The error names the place and not the value.                                                  |
| A value that does not fit its field becomes unknown | Prose, addresses, provider IDs, UUIDs and keys cannot reach a finding, a model or a decision. |
| A section says how much was read                    | `complete`, `partial`, `denied`, `not_entitled` or `failed`. The last three hold no items.    |
| A reading is an operation of the manifest           | Any other name is refused. `local` is for files such as a lockfile.                           |
| Something that was read has a receipt               | Its digest is the evidence of every finding.                                                  |

Two things are left to the adapter:

- **Never put a secret, an address or a provider ID into a field.** The check goes by shape. A short random word looks like any other word, a host such as `acme.io` like a package, an address such as `203.0.113-a7` like a version, and a phone number like a code. The other way round, `1.0.0-0` becomes unknown.
- Set `itemRef` to `itemRefOf(projectKey, kind, providerId)` for WAF rules and whatever else can be there several times for one resource. Without it the items cannot be told apart, and the fix of one of them stays `unknown`.

## The answer

A report has findings and, for every rule and zone or account, its `coverage`. **No finding means that nothing is wrong only where the coverage is `complete`.** A zone or account without a requirement is listed as `none`.

- `fail`: the snapshot shows it. The finding holds the values, the evidence and how to test it again.
- `unknown`: a section or a field was not there, older than 24 hours, from the future, or contradicted by another reading.
- From a partial list, what was seen counts. "It is missing" and "there is nothing else" do not.
- If several items show the same condition, the worst one is the finding and `others` has the values of the rest.
- The same input gives the same report. `findingRef` depends on project, rule, resource and condition, not on values, times or the rule's version.

## Over time

| Status     | How it gets there                                                                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`     | A report shows it. It stays open when it is not seen any more, or when nobody could look.                                                                  |
| `unknown`  | Nobody could tell. A complete reading from later, without it, answers the question.                                                                        |
| `accepted` | A person decided so, for a limited time. Another value, one more item, another rule version, a withdrawn exception or the end of that time opens it again. |
| `resolved` | Somebody independent verified it with new evidence, see [remediation](../remediation/README.md). It opens again if seen.                                   |

`events` keeps every step. Findings are plain values, and the host stores them. It must not let two writers replace each other's list.

## Limits

- No adapter fills a snapshot yet. That needs [#78](https://github.com/GeneratedArt/model/issues/78), [#79](https://github.com/GeneratedArt/model/issues/79) and [#81](https://github.com/GeneratedArt/model/issues/81).
- A package can be named like a hostname, such as `socket.io`, so a hostname in that one field is not recognised.
- Synthetic and observed findings need separate lists. `advance` refuses to mix them.
- An adapter that names something wrongly makes a wrong finding. The receipt shows which reading to look at.
- `resolve` accepts only a verification made in the same process.

```bash
node --test "packages/cloudflare/test/findings/**/*.test.ts"
```
