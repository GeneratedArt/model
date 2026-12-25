# Errors and answers

Every tool answers with the same envelope. [`src/core/contracts/outcome.ts`](../../core/contracts/outcome.ts) defines it.

| `status`      | Data | What to do                                                      |
| ------------- | ---- | --------------------------------------------------------------- |
| `ok`          | yes  | Use it. Everything asked for is there                           |
| `partial`     | yes  | Read `provenance.coverage.missing` before you conclude anything |
| `denied`      | no   | Stop. Do not ask for wider access to get past it                |
| `unavailable` | no   | Nothing is known about the resource                             |
| `failed`      | no   | Correct the request, or report the fault                        |
| `unknown`     | no   | A change may have happened. Read the provider first             |

`error.retry` is `never`, `later` or `after_reading`. An unknown count is `null` and never zero. `provenance.evidenceClass` is `synthetic` for everything so far.

## Rules that stop a call

`error.reason` is one of these when the connector itself stopped the call.

| Rule                                                                       | Meaning                                                 | Request sent          |
| -------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------- |
| `unknown_tool`, `invalid_input`                                            | The call does not fit the reference                     | no                    |
| `no_context`, `not_granted`, `grant_expired`, `wrong_environment`          | The grant does not cover it                             | no                    |
| `policy_denied`                                                            | Policy refused, or did not answer. The receipt says why | no, or withheld after |
| `stale_registry`                                                           | The tools changed. List them again                      | no                    |
| `withdrawn`, `operation_missing`, `operation_disabled`, `no_adapter`       | The tool is not on. The reference says why              | no                    |
| `too_many_calls`, `shutting_down`                                          | The server is busy or stopping                          | no                    |
| `cancelled`, `deadline_exceeded`                                           | Stopped before an answer. Only for reads                | perhaps               |
| `adapter_failed`, `malformed_output`, `output_too_large`, `output_blocked` | The answer was withheld                                 | perhaps               |
| `audit_unavailable`                                                        | No receipt could be stored, so no answer                | perhaps               |
| `outcome_unknown`                                                          | A change was sent and its result is not known           | yes                   |

Other reasons come from the adapter. They name a rule or a place, or say `withheld`.

`provenance.requests` counts what was sent. If that is not known, `coverage.missing` has `request_count`.

## Lists

`limit` is at most 100. `nextCursor` continues a list. It is sealed, works only for the same caller, project, environment and query, and ends with the grant or after 15 minutes. `null` means the end.

## What is left out

Provider IDs are replaced by aliases. An answer that looks as if it held a credential is withheld. Tools never return secret values, request bodies or raw logs.
