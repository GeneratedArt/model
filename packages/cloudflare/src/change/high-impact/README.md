# High-impact changes

Safeguards for changes that lose something or handle a secret, for [#94](https://github.com/GeneratedArt/model/issues/94). **Simulation only.** Every path refuses a provider that is not a fixture, and nothing here makes a live operation eligible.

```ts
// The owner's desk has a planner and an executor of its own. The ordinary ones do not know these kinds.
const planner = new ChangePlanner({ kinds: deletionKinds({ store, now, zones }), ... });
const rotator = new SecretRotator({ secrets, vault, channel, health, authorizer, approvals, audit, clock });
const simulation = await simulateMigration(context, { migrationRef, report }, { planner, evidence, clock });
```

## Deleting

Kinds: `worker.delete`, `d1.delete`, `kv.delete`, `r2.delete`, `queue.delete`. Spec: `{ confirm, retirementRef, backupRef }`, where `confirm` is exactly `delete <environment> <kind> <alias>`.

It takes two phases, days apart:

1. **Retire.** Remove every use with ordinary, reversible changes. `baseline` then shows `usedBy: []`, and the owner records a `Retirement` with the digest of that state.
2. **Delete.** A plan is made only if nothing below is missing.

| Evidence   | Rule                                                                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Retirement | 7 days old, for this resource, and the state still has the recorded digest                                                               |
| Backup     | Taken after the retirement and at most 7 days ago, restored and found the same, kept for 30 more days                                    |
| Contents   | Worker: code, configuration and each secret. D1 and KV: data. R2: data and configuration. Queue: configuration, and data if it holds any |
| Use        | No binding or log setting of a Worker, Pages project, route, domain, timer, queue, public access or custom domain leads to it            |

A Worker, zone or project that the grant does not cover may use the resource, so it counts as a user. An answer of the provider that lacks a list, a name or a time is refused, and never read as "not used". The executor checks all of this again, records included, before it uses the approval and right before it deletes. The step is `irreversible` and has no recovery. A lost answer is settled by looking, and the request is never sent twice.

Records come from an `EvidenceStore` that the owner keeps. This module checks what they say, not whether it is true.

After a deletion:

| Resource | What can be done                         | What stays lost                                |
| -------- | ---------------------------------------- | ---------------------------------------------- |
| Worker   | Deploy the backup as a new Worker        | Version history, logs. Owners set secrets anew |
| D1       | Load the backup into a new database      | The provider's restore points                  |
| KV       | Load the backup into a new namespace     | Expiry times                                   |
| R2       | Create a new bucket and load the backup  | Anything written after the backup              |
| Queue    | Create a new queue with the old settings | Messages                                       |

Nothing here empties a bucket. The provider refuses to delete one that holds an object. Deleting DNS records, routes and domains, `d1.restore`, and any deletion by wildcard or for a whole account are not offered.

## Secrets

`SecretRotator` plans, runs and undoes one rotation. No type has a place for a value: the channel, which only the trusted broker implements, takes it from the vault. The [planner](../planner/README.md) and the [transport](../../core/transport/README.md) still refuse every operation of data class `secret`.

- Only a registered secret can be rotated. The vault must hold the new value and the one in use now, both usable for 7 more days. It must also say that the old one is in use (`isInUse`), or `undo` could bring back something else. The provider cannot confirm that.
- The approval is for one plan and is used once. The plan names the operation and the digest of the manifest, and does not run with another one. What it began can still be settled or undone.
- A real channel must compute the digest it passes to `policy.signing` from the reference of the value it is about to send. Copying it from the approval would prove nothing. The fixture channel copies it.
- `rotated` needs a stored value, a record and a healthy Worker. `unknown` means that either value may be in use. `unhealthy` means that `undo` is due, which is another plan with another approval.

With the real `createIdentity`, the owner's desk connects two things. `planIsCurrent` also asks the rotator, because the planner does not know these plans. The channel asks `policy.signing` right before the value leaves, or the log takes no `stored`:

```ts
const planIsCurrent = async (context, digest) =>
  (await rotator.planIsCurrent(context, digest)) || (await planner.planIsCurrent(context, digest));
```

A model may see the plan. The vault references are the operator's input and never arguments of a tool.

## Migrations

`simulateMigration` judges a [dry run](../storage/README.md). `isEligible` needs an approved repository change with exactly these files, whose author did not approve it, and a dry run, a test restore and a rehearsal on a restored copy that are each at most 7 days old and whose questions about the rows all passed. `isApplied` is always `false`: no operation of the connector applies a migration. That is also why it takes no approval. It refuses a dry run of another project or environment, asks policy whether the caller may plan changes of the database, and counts a grant or policy that changed since the dry run as a problem.

## Tools

| Tool (#95)                                               | Here                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------- |
| `delete_resource({resourceAlias,baselineRef,backupRef})` | `ChangePlanner.plan` with a deletion kind. The host adds the records |
| `rotate_worker_secret`                                   | `SecretRotator`, from the owner's desk only                          |
| `apply_migration({migrationRef,databaseAlias})`          | `simulateMigration`                                                  |

## Limits

- The provider does not show writes to KV and R2, so a write after the retirement goes unseen there. A D1 write shows only if it changes the size of the file.
- Requests to a `workers.dev` address, other accounts, and tokens that reach a resource directly are not seen.
- A rotation has no journal, so keep the plan. After `unknown`, policy refuses every other change of the Worker until `settle` found out which value is in use. The channel has to see that for itself (`inUse`), because what the vault handed over may have got lost. If it cannot tell, the Worker stays blocked. If the old value is still in use after a signature, `settle` waits until 30 seconds after the plan expired.
- `settle` finds no end, and the Worker stays blocked, if a third value is in use, or if somebody else stored the new value and the run had signed nothing.
- The log only knows what was signed. If a channel breaks its contract and stores a value without that, `closeUnsent` of the log says that nothing was sent.
- `undo` works once the vault says which value is in use. Two processes are not kept apart, except by the approval.
- No real channel exists. Nobody has tried how it could see which value a Worker uses.
- The provider's permission names come from its pinned schema and were not tried.

```bash
node --test "packages/cloudflare/test/change/high-impact/*.test.ts"
```

Migration evidence is eligible only against the same reviewed manifest and current policy and grant revisions as the dry run. The review rechecks that scope after gathering repository and rehearsal evidence. Eligibility is a proposal for a separate decision and never reports that a migration was applied.
