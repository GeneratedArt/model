# Usage and cost

Specified in [#87](https://github.com/GeneratedArt/model/issues/87). Everything here reads. There is no operation for budgets, payments, top-ups or subscriptions.

| Function         | Arguments                        | Data                                                        |
| ---------------- | -------------------------------- | ----------------------------------------------------------- |
| `inspectUsage`   | `scopeAlias, window, metricKeys` | quantity per metric, day and owner, metrics nobody reported |
| `inspectBilling` | `scopeAlias, window`             | rated cost per metric and day, totals per currency          |

Windows are whole UTC days, up to 31. The host supplies two more ports: `ownsAccount` says whether the account belongs to the caller's project alone, and `budget` limits queries per project, because the provider allows few.

## Shared accounts

- **Usage** is grouped by zone. Only zones granted to the project are shown. The rest is `hasUnassigned: true`, without a number.
- The answer about the whole account reaches this process before it is filtered. So the host has to run this connector where that is acceptable, and give the credential only there.
- **Cost** cannot be grouped by zone. For a shared account it is refused before a request is sent. It is not divided by a guess.

## Amounts

- A unit that is not a plain word is `unrecognized`, and its quantity is null.
- Whole billionths of the currency, so that totals add up exactly. Currencies are never added to each other.
- A row without a price counts in `unpriced`, and its day is partial or has no value. It is never free.
- Corrections are separate lines and can be negative.
- The figures are rated usage and not an invoice: `basis: "rated_usage"`, `isInvoice: false`. Taxes, credits and contract terms are not in them.
- The last day is `settling`. That margin of one day is ours.

## Methods

- `costPerOperation` divides the metered cost of a window by the operations completed in it. Failed operations are in the cost. Without completed operations there is no figure.
- `findSpikes` compares a day with the median of the complete days before it.
- `compareBudget` never says `within` for an incomplete total. It only reports.
- Estimates of inference cost are a metric and an origin of their own, `cost.inference_estimate` and `local_estimate`, and `total` refuses to mix them with metered cost.

Each function makes one request.

## Permission evidence

The shared `billing.usage.query`, `POST /accounts/{id}/billable/usage` with Billing Read, as named in the schema. Same source and date as in [metrics](../metrics/README.md). The shared manifest has it switched on, as a read. The schema also accepts Billing Write, which nobody should grant for this. Nothing here has been tried against a real account, and availability depends on the account. `GET /billing/usage` is deprecated and `GET /billable-usage` is not open to Enterprise, so neither is used.

## Recovery

`rate_limited` from our own budget: wait for `retryAfterMs`. `not_entitled`: the account has no such data, so stop. `policy_denied` for cost: the account is shared, and only its owner can look.

```bash
node scripts/test.mjs packages/cloudflare/test/signals/usage
```
