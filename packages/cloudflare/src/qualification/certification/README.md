# Certification

Owned by [#105](https://github.com/GeneratedArt/model/issues/105). It plans and runs a check of the connector and keeps apart what was simulated and what was real.

**Nothing here is certified.** No real read, no development change and no production change has taken place. This repository has no host that leads to a real account, so the real modes can only be refused here. An owner has to decide on them.

```ts
import { certifyConnector } from "../qualification/certification/index.ts";

await certifyConnector({ suiteRef: "connector-public/v1" }, { revision, preparedBy });
```

## Modes

| `mode`           | Does                                                                                             | Evidence class                  |
| ---------------- | ------------------------------------------------------------------------------------------------ | ------------------------------- |
| `mock` (default) | Runs the [public suite](../bench/README.md)                                                      | `mock`                          |
| `real_read`      | Checks the token, reads samples and compares them with an independent source                     | `real_read` over a real network |
| `dev_write`      | Creates, deploys, rolls back and cleans up in a disposable environment, 20 times                 | `dev_write` over a real network |
| `production`     | Always refused. It is rehearsed in development, and each real change needs a decision of its own | None                            |

The class follows from the network port that requests really went through. A real mode over fixtures gives `mock`, and so does an answer that calls itself synthetic. `requests.real` counts what a real provider got all the same. A run that uses both kinds of provider stops. No [gate](../../supervision/autonomy/README.md) accepts `mock`. A refused real run never turns into a synthetic one.

## Stages

1. **Synthetic.** Everybody can run it. It finds regressions.
2. **Plan.** `planCertification(scope, { revision, preparedBy })` sends nothing. It lists operations, permissions, the least number of requests, the caps, the evidence and the stop rules. `planProblems` says what has to be settled first.
3. **Decision.** The owner decides on the digest of the plan. It covers the commit, the operations and every line of the scope. `dev_write` needs four decisions: `create`, `deploy`, `rollback`, `cleanup`. The host looks a decision up. No caller can pass one in, and the builder cannot make it.
4. **Run.** The host passes `RealPorts`. The report goes to private storage.
5. **Review.** Somebody who did not build the connector reviews the report. Then the gate of the phase and the owner decide. `complete` is a finding and no permission.

## Scope

`parseScope` is the exact schema. A scope is private, is loaded by name and holds aliases only.

| Field               | Rule                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts`, `zones` | Exact aliases. Samples stay inside them                                                                                                                                                                                                                                   |
| `operations`        | IDs with the digest of the descriptor. A changed path, permission or risk stops the run                                                                                                                                                                                   |
| `grant`             | Name, revision and exact permissions. A token that can do less or more is refused                                                                                                                                                                                         |
| `window`            | At most a day                                                                                                                                                                                                                                                             |
| `requestCap`        | Counted at the network, retries and the token check included                                                                                                                                                                                                              |
| `costCap`           | In millionths of the currency. An unknown cost stops the run                                                                                                                                                                                                              |
| `outputRef`         | A name for private storage. A report that cannot be stored is not complete                                                                                                                                                                                                |
| `evidenceDigest`    | Reads only. Fixes the independent answers before the first request                                                                                                                                                                                                        |
| `samples`           | Reads only. Operation, target, page size and what to compare                                                                                                                                                                                                              |
| `trials`            | Development only. How many, the proof that a restore has worked, the operations of each step, and `disposable`: existing resources that a trial may change but never delete, each by its path, such as `queues/<id>`. Then the scope has one account and at most one zone |

## What it checks

- Before the first request: plan, decisions, window, cap, evidence. Any problem gives `refused` and sends nothing.
- Before each request: the decision still stands, commit and manifest are the same, the cost is known and under the cap, window, request cap and cancellation, and that method and path belong to an approved operation on the provider IDs of the approved accounts and zones. This sits below the connector, so it holds even if the connector is wrong.
- In a trial only the operations of the present step pass. A change has to be about something that this trial made, as the provider's own answer said, or that the scope lends. Something lent cannot be deleted.
- A cleanup counts only if the provider confirmed that everything the trial made is gone.
- After the run nothing passes any more, even if the host keeps the port.
- The token is checked first, after a denial and at the end.
- An answer for which no request was seen is `failed`.

## Results

`complete` means that every sample matched and every trial ended clean. `failed` means that something was wrong. Everything else is `incomplete`, and `stoppedBy` names the rule. Samples that were not read are listed as `skipped`, and one without an independent answer as `nothing_to_compare`. `leftBehind` lists trials whose resources may still exist. After an uncertain step or a withdrawn decision nothing more is sent, so a person has to look and clean up. `lasting` counts additions to a lent resource that the provider keeps for good: versions and deployments of a lent Worker, and restores of a lent database. A clean trial can have some, so read it before you lend that resource again. Anything else that a trial adds to a lent resource has to be removed again. The connector cannot remove a queue consumer or a WAF rule, so a trial that adds one to a lent queue or ruleset fails.

`access` says what happened in this run. One successful read does not show which permission was needed, and `denied` does not show why.

The report has digests in place of answers. A short answer can be guessed from its digest, so the report is private.

## Borrowed queue restoration

A synthetic trial that lends a queue pins the `queue-settings/v1` projection in `trials.restoreEvidence`. It includes the exact account-scoped queue path and the three settings `delivery_delay`, `delivery_paused` and `message_retention_period`. The separately injected reader reports the exact trial and phase, its author, the observation time and full settings. The preflight must match the pin before a trial writes. The guard accepts a compact JSON `settings` patch with the approved scalar fields and records which fields may have been touched before dispatch. Unsupported borrowed PATCH and PUT requests are refused before dispatch.

After cleanup the independent reader must return fresh evidence from the same source. A changed projection fails the trial. A missing, stale or mismatched observation leaves it incomplete and records the trial in `leftBehind` for manual recovery. A cleanup acknowledgment alone cannot clear it. Keep the report private because it contains provider paths and digests. The restoration reader has a synthetic implementation in tests.

## Recovery

| `stoppedBy`                                          | Do                                                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `cancelled`, `outside_window`, `request_cap`         | Write a new scope and ask again. The old results stay `incomplete`                                        |
| `cost_cap`, `cost_unknown`                           | Find out what costs money before anything else is sent                                                    |
| `token_not_active`, `wrong_account`, `grant_changed` | Stop using the token and ask who manages the credentials                                                  |
| `permission_missing`                                 | Check the operation's documentation. Do not take a wider token to get past it                             |
| `permission_too_wide`                                | Ask for a token with exactly the listed permissions                                                       |
| `revision_changed`                                   | Plan again at the new commit                                                                              |
| `approval_withdrawn`                                 | Ask the owner. Look at `leftBehind`                                                                       |
| `mixed_networks`                                     | A defect of the host: it used a synthetic and a real provider in one run                                  |
| `unexpected_request`                                 | A defect of the connector or its host. Report it with the operation, without the URL                      |
| `step_uncertain`, `cleanup_failed`                   | Read the environment by hand. Do not repeat the step                                                      |
| `restoration_changed`, `restoration_unverified`      | Check and record the full borrowed settings through the independent reader before approval of a new trial |
| `output_failed`                                      | Repair the storage and run again                                                                          |

## Limits

- The host is trusted: it says who decided, what a request costs and what the token may do. Nothing here checks a signature.
- The guard covers the REST API. A scope with GraphQL or S3 operations is refused, because their requests share a path.
- `zones.list` has no account in its path. It shows what the token can see, so the token itself has to be limited to the scope.
- The provider does not always tell which permissions a token has. The host then has to answer from the record of how the token was made, and the reviewer has to know that.
- The borrowed queue guard checks the request body against the approved scalar projection. Other synthetic trial writes still depend on isolation of the whole disposable environment.
- A trial learns what it made from the answer to a `POST`. Resources that are made in another way cannot be cleaned up by it.
- Evidence of the independent source counts for a week.
- A sample that matches shows one answer at one moment. It says nothing about products that are not in the scope.

```bash
node --test "packages/cloudflare/test/qualification/certification/*.test.ts"
```
