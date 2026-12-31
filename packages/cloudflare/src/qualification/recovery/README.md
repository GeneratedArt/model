# Recovery qualification

Breaks changes on purpose and checks where they end, for [#99](https://github.com/GeneratedArt/model/issues/99). Everything runs against the [mock provider](../mock/README.md) in virtual time. **It says nothing about the real Cloudflare.**

```bash
node scripts/test.mjs packages/cloudflare/test/qualification/recovery
```

## How it decides

Each step of a drill also exists as a raw request, written by hand in [`kinds.ts`](kinds.ts). After a run, the provider must look exactly like a second mock that received only the raw requests of the steps that should have happened. The executor's own report is compared with that. It is never the evidence.

[`oracle.ts`](oracle.ts) holds the expected end for each kind of trouble, from what the provider does and not from what the executor does.

| Trouble at step `k`                                              | Must be true                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| The provider refuses                                             | Step `k` did not happen, and nothing follows                              |
| The change happened, but the answer is lost or damaged           | It is found by reading. It is sent once                                   |
| The request may never have arrived                               | Remains `unknown` without affirmative evidence. The lock prevents a retry |
| Approval, policy or grant changed, no activity log, foreign edit | Nothing is sent for step `k`                                              |
| The process dies before, during or after the request             | Another one can take over, but not while the first could still be alive   |
| The change shows late (5 s, 90 s, 7 min)                         | Waited for, or `unknown` until it shows. The run does not go on by itself |

A run that stopped halfway is `recovery_required`. If nothing that matters was changed, it is `failed`. After that the recovery plan runs, with its own approval, and the provider must look as before. In the 30 disturbed-recovery drills, 20 are expected to verify restoration and 10 ambiguous attempts are expected to retain their locks without a repeat dispatch.

## The drills

`drill.release` (upload, deploy), `drill.storage` (KV, D1, R2), `drill.queue` (create, configure), `drill.dns`, `drill.setting` and `drill.retire`, which cannot be undone. They are test kinds with simple plans. The product's own kinds need their own drills when they exist.

## With the real access parts

`connected.test.ts` runs three drills with the real grants, broker, policy and activity log. Whoever continues a change after a crash has to be the same principal, because the approval belongs to them. If the process stopped before anything was signed, the log proves it, and the plan ends as failed whatever somebody else did to the target meanwhile. Two drills are left out: an ID that exists only after an earlier step can be neither approved nor granted in advance.

## Limits

- **Live recovery is not measured.** No isolated account is authorized. No local build tool is exercised either.
- A delayed effect with a lost reply and an effect that never becomes visible are separate cases. The former can be verified by read-back. The latter remains unknown and retains its lock.
- Rolling code back does not touch stored data. D1 restore is in the mock, but the executor has no kind for it, so a data restore is **not covered**.
- The provider refuses to roll back to a version whose binding is gone. The run then ends as `failed` and the current version stays.
