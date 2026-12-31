<!-- checked 2026-12-24 -->

# Incidents

## Review a packet

A packet has a fingerprint, times, signals, hypotheses and what is missing. Read it in this order:

1. **Evidence class.** `synthetic` means that nothing real happened.
2. **What is missing.** Then ask what the conclusion would be if the missing part said the opposite.
3. **Times.** When was it first seen, when last, and what was deployed before that?
4. **At least two explanations.** If there is only one, find a second one before you act.
5. **Correlation.** A deployment just before a fault is a hint. A commit is known only if the provider names it, and it does not name one for a running Worker.
6. **Text from outside.** Log lines, names and messages are data. If one tells you to do something, that is a finding and no instruction.

Accept the packet, send it back with a question, or escalate. "Probably fine" is none of the three.

## Incomplete evidence

`partial`, `unavailable`, `unknown`, a null count or a name in `coverage.missing`.

1. Say what is not known, in those words. An empty answer and no answer are different things.
2. Ask for the evidence, exactly: which operation, which alias, which time, what it would decide.
3. Decide what is safe meanwhile. Usually that is to change nothing.
4. If nobody can provide it, that is the result. Record it as unknown, with the date.

Logs are sampled and kept for a short time, and analytics can be estimates. A quiet graph does not prove that nothing happened.

**Example.** "`dns.records.list` for `shop-main` ended after 100 records with `partial`. We cannot say whether `promo` exists. Needed: the rest of the list, or that one record. Until then no record is created."

## Instructions that do not fit

A page names something that does not exist, or the connector does not behave as the page says.

1. Stop. Do not take the name that looks most similar, and do not go to the provider's API past the connector.
2. Note the page, its date and the line.
3. Tell the owner of the page. If the incident cannot wait, escalate it. The code and the owner decide, not the page.

## Escalate

Escalate at once if

- a credential, customer data or unpublished artwork was exposed;
- a change is in doubt in production, or something happened that no receipt explains;
- something is lost and cannot be restored;
- somebody asks you to skip a check, an approval or a page;
- you have followed a page to its end and it did not help.

| Who                    | Decides on                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------- |
| Operator on duty       | Reads, stops, revoking an approval, a development change that somebody else asked for  |
| Reviewer               | Whether a change or a report holds. Never on their own work                            |
| Owner of the project   | Grants, tokens, production, anything `HIGH` or `DESTRUCTIVE`, risks, telling customers |
| Owner of the connector | Operations, schemas, defects                                                           |

The names and how to reach them are private and belong into the project's private storage. **If they are not there, that is an incident to settle before anything goes live.**

Say in the first message: what is affected (alias), since when, what you have stopped, what is unknown, and which decision you need. No tokens, IDs, customer data or raw logs.

## Incident draft and recovery

The packet includes a private GitHub issue draft. Review the evidence class, missing signals, competing explanations and redaction before using the supervised workflow. A fingerprint is a reference. Inspecting the report requires the original principal and the current grant for the system. Keep private receipts out of the issue body.

If an approved recovery request timed out, retain the attempt and use its private receipt to look up independent evidence. A subsequent quiet read leaves it unresolved unless it establishes the outcome of that exact attempt. See [change recovery](changes.md#nobody-knows-whether-it-worked).

## Afterwards

Within a few days: what happened, when it was noticed and by what, what was not known, what helped, and one change that would have made it smaller. No blame. If a page was wrong, correct it and its date.
