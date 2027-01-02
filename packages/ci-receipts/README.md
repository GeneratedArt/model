# CI receipts

Issue [#10](https://github.com/GeneratedArt/model/issues/10). Turns downloaded CI artifacts into attributed observations, or a quarantine entry with a reason code.

```bash
pnpm test packages/ci-receipts
```

The package never talks to a network, never writes to GitHub and holds no credential. The caller injects a transport and an expectation that names the exact repository, commit, workflow, run, attempt and numeric job ID.

## The twelve controls

The issue refers to twelve controls in an earlier Drive proposal. **That document could not be read from this session.** The list below is derived from the issue's own implementation steps. Someone with Drive access must compare it with the proposal before the issue can close.

| Control                                                           | Module                         | Test  |
| ----------------------------------------------------------------- | ------------------------------ | ----- |
| Redirects stay on allowed HTTPS hosts and drop credentials        | `transfer.ts`                  | `C01` |
| The digest comes from the provider record, not from the artifact  | `transfer.ts`, `collector.ts`  | `C02` |
| Transfers have a size cap, a deadline and truncation detection    | `transfer.ts`                  | `C03` |
| Archives are bounded and member paths are safe                    | `zip.ts`                       | `C04` |
| UTF-8 and JSON are strict and schemas are closed                  | `strict-json.ts`, `parsers.ts` | `C05` |
| Text is redacted before it can be stored                          | `redact.ts`                    | `C06` |
| Observations and the checkpoint commit together or not at all     | `store.ts`                     | `C07` |
| Repository, commit, workflow, run and attempt all match           | `identity.ts`                  | `C08` |
| A collector failure cannot change a CI verdict                    | `collector.ts`                 | `C09` |
| IDs are stable. A repeat is ignored and a conflict is quarantined | `store.ts`                     | `C10` |
| Pass, fail, skip, incomplete, missing and advisory stay separate  | `parsers.ts`, `collector.ts`   | `C11` |
| A result is bound to the patch and the oracle that produced it    | `identity.ts`                  | `C12` |

Every fixture is synthetic and is built in `test/helpers.ts`.

A complete synthetic report produces `synthetic-pass` on the sidecar. A corresponding shared
receipt can describe the fixture's successful checks with synthetic provenance. Only a
complete independently bound observed report can produce `verified-pass`. Mixed evidence
classes are rejected, and a synthetic pass never establishes agreement with a live CI gate.

`toReceipt()` turns the stored results of one job into a shared contract `Receipt`. It never copies the CI conclusion, and the caller must say whether the evidence is synthetic.

Its `actor` is the runner and not the author of the patch. It proves nothing about who wrote the change, so a consumer that separates author from approver (#13) needs the author from another record.

`patchDigest` is compared and never computed here. The host gives it, and it has to be the value on the writer's receipt. The orchestrator (#16) computes that one, and it covers the base revision and the diff.

A `Receipt` has no place for `oracleDigest`. A check keeps its ID when the test behind it changes, so a receipt alone cannot tell a repair from a weakened test. The stored result has the digest.

## Limits

- No product workflow emits the manifest this package requires. Until one does, real product artifacts are quarantined. Adding it is a change to `GeneratedArt/website`, which is out of scope here.
- A host must join an independently recorded `generatedart.ci-producer-binding/v1` to the authenticated repository, run attempt and job record. It fixes the repository and job IDs, run, attempt, checked-out SHA, patch, oracle, and artifact ID and digest. An artifact manifest cannot supply this binding or override it. The synthetic fixture exercises independent contradictory bindings. Both product repositories still need reviewed producers.
- GitHub's artifact record does not state the run attempt. The caller must take it from an attempt-specific job record. A matching timestamp alone cannot clear the independent binding.
- The private receipt store uses version 3. Older stores lack the independently bound job ID and require recollection. Keep the old store for audit and collect into a separate path.
- The Foundry and Playwright parsers were written against the documented report shapes and synthetic samples. They have not read a report from a real product run.
- Redaction finds known credential shapes and planted markers. It cannot find an unknown secret format.
- The outcomes are evidence about a run. They do not say that the tested code is correct.
- In Node's TAP output an empty suite is `skip`. A test without a function, or a file without tests, looks like any other pass there. TAP does not show the difference.
