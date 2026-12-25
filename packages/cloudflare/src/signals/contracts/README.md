# Signal contracts

Shared by the other `signals/*` lanes. Specified in [#70](https://github.com/GeneratedArt/model/issues/70). Nothing here reads from a provider.

```ts
import { parseSignal, reconcile, total } from "@generatedart/cloudflare/signals/contracts";
```

## Records

- **`Signal`** is one quantity over one window. [`signal.ts`](signal.ts) lists every metric with its unit and `SIGNAL_SCHEMA`.
- **`Change`** is a deployment or build with its commit, time and result. `fromReceipt` makes one, and a failure count, from a CI `Receipt` of `@generatedart/contracts`.
- **`Incident`** is a condition in one scope, with evidence and hypotheses. Its fingerprint covers project, environment, scope, condition, resources and first window, so it stays the same while the incident goes on.
- **`SignalOperation`** is a provider operation with what is known of its permission. All of them are reads and all are disabled.

## Meaning

- Windows are half-open, `[start, end)`, in UTC.
- `value: null` means not measured, and `coverage.reason` says why. `0` is a measurement. The schema refuses mixtures of the two.
- `partial` counts are lower bounds. They can show that something happened and never that nothing did.
- Sampling and coverage are separate. A sampled count can cover its whole window. `sampling.interval` is null when the provider does not say.
- Provider metrics, CI receipts and local estimates are different origins. `total` refuses to add them.
- Two exact readings that differ are a conflict without a value. Two sampled ones keep the later value and become partial.
- Age counts from the end of the window. Reading old data again does not make it fresh.
- `relateChanges` orders a change against the whole first bad window and allows for clock skew. Otherwise the order is unknown. Order in time is not a cause, and `causeEstablished` can only be `false`.

`Outcome` carries no receipt ID, so `receiptRef` of a provider signal is a digest of the provenance.

## Tests

```bash
node scripts/test.mjs packages/cloudflare/test/signals/contracts
```

[`provider.ts`](../../../test/signals/contracts/provider.ts) is the scripted provider for all signal lanes. Its IDs and numbers are invented.
