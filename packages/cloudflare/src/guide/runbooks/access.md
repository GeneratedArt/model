<!-- checked 2026-12-24 -->

# Access

Grants, tokens and denials. How the parts work: [grants](../../identity/grants/README.md), [policy](../../identity/policy/README.md), [broker](../../identity/broker/README.md).

## Add a project

Done by the owner, in private storage outside every repository.

1. Choose the project key. It is public, so it names no customer and no account.
2. Write the resource map: which alias means which provider ID. IDs belong only there.
3. Write the grant: principal, role, environment, aliases, tools, operations and an end date. Start with reads.
4. Sign both. An unsigned one is refused.
5. Ask for the list of tools as that principal. It must show the granted ones and nothing else.
6. Ask for something of another project. It must be refused, and nothing must be sent.

Do not add a zone that two projects share before the owner has agreed: a zone grant shows everything in the zone.

## Choose a token

One token per project, environment, account and use. `read`, `dev-write` and `high-impact` are three tokens.

1. List the operations of the granted tools in the [tool reference](../reference/tools.md).
2. For each operation take **one** of the permissions it names, the narrowest. Prefer one that ends in "Read" or "Metadata Read". An operation without a named permission is switched off, and stays so.
3. Limit the token to the one account and the zones of the grant. Give it an end date.
4. Prefer an account token. It does not end when a person leaves.
5. Put it into the vault. It goes into no file, prompt, issue or environment variable.

Example for reading zones and DNS: `zones.list` needs "Zone Read" and `dns.records.list` needs "DNS Read". "DNS Write" is also accepted by the provider, and is wrong here.

## Verify a token

1. An operator stages the generation and verifies it. The provider must answer that it is active.
2. **That says nothing about its permissions.** Compare them by eye with the approved list, and record who did it and when.
3. Activate it. A verification counts for 15 minutes.

A token that can do more than approved is replaced, not kept "for later".

## Rotate a credential

Only the owner creates, rolls or deletes a token. The connector cannot.

1. The owner creates the next generation with the same permissions and puts it into the vault.
2. The operator stages, verifies and activates it. The old generation ends in the connector, and its running calls stop.
3. Make one read. It must be `ok`.
4. The owner deletes the old token at the provider. Until then it still works for anyone who has it.

Calls that were running end as `unavailable`. A change among them can be in doubt: go to [Nobody knows](changes.md#nobody-knows-whether-it-worked).

## Revoke a credential

1. The operator revokes it in the connector. This is final for that credential.
2. The owner deletes the token at the provider. **Step 1 alone does not end the token.**
3. Another process of the connector notices at its next signature, not before.
4. List the changes without a known result and settle each one by reading.

## A credential was seen

In a log, an issue, a prompt, a commit or an answer.

1. [Revoke it](#revoke-a-credential), at the provider too. Do this first. Do not wait until you know whether anyone used it.
2. Do not copy the text. Say where it is: file, line, time.
3. Remove it where you can. That does not make it secret again, and Git keeps old versions.
4. Read `audit_logs.list` for the time since it was exposed, if a grant allows it. No entry does not prove that nothing happened.
5. Find out how it got there. The connector replaces such text in its answers, so a leak through it is a defect: report it privately with the rule and the place.

## A call is denied

`denied` and `unavailable` are answers and no faults. Look at the code:

| Code               | Means                                                                                                 | Do                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `policy_denied`    | The connector refused, for want of a grant or because it belongs to another project. Nothing was sent | Check the alias. An operator reads the reasons with `explain`. Do not show them to a model |
| `approval_invalid` | No approval, or one for something else                                                                | Ask for an approval of exactly this plan                                                   |
| `unauthorized`     | The provider does not accept the token                                                                | [Rotate a credential](#rotate-a-credential)                                                |
| `forbidden`        | The provider refuses the operation                                                                    | See below                                                                                  |
| `not_entitled`     | The plan of the account does not include it                                                           | Report it as unavailable. Nobody buys a plan to get rid of an error                        |

For `forbidden`, compare the token's permissions with the ones the operation names. If one is missing, ask the owner for a token with that one permission. If none is missing, the provider's schema and its behaviour differ: record it in [Risks](risks.md) and leave the operation off. Never try a wider token to see whether it helps.
