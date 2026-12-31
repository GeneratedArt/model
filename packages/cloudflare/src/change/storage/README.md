# Storage and queue changes

Plans for creating and configuring D1 databases, R2 buckets, KV namespaces and queues, and a dry run for D1 migrations, for [#90](https://github.com/GeneratedArt/model/issues/90). They run through the [planner](../planner/README.md), against a fixture provider only.

```ts
const planner = new ChangePlanner({ kinds: storageKinds(registered), ... });
const input = { database, files, applied, restoreTest };
const report = await dryRunMigration(context, input, { planner, store, clock });
```

| Change                                                | Undo                                                 | Raised risk                                                         |
| ----------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| `d1.create`, `r2.create`, `kv.create`, `queue.create` | None. The new, empty resource stays                  |                                                                     |
| `queue.configure`                                     | Old settings. Expired messages are lost              | `HIGH` if retention gets shorter, also on the way back              |
| `queue.consumer`                                      | Old settings. A new consumer is not removed          | `HIGH` without a dead letter queue                                  |
| `r2.public_access`                                    | Closing is reversible. What was public may be copied | Always `HIGH`                                                       |
| `r2.lifecycle`                                        | Old rules. Deleted objects are lost                  | `HIGH`, `DESTRUCTIVE` if a new rule deletes, or one that comes back |
| `d1.configure`                                        | Reversible                                           |                                                                     |

## Creating

- Only resources in `registered` can be created, and never in production.
- The name follows from the alias, such as `ga-dev-cache`. Asking twice finds the first one, and a lost answer is settled by looking for the name.
- It is a conflict if the name exists with other settings, twice or in capitals, or if the alias already belongs to another resource.
- Quota and cost are `null`, which means unknown. The plan says how many resources exist.
- The new resource can be used once the grant names it. That is not part of the plan.

## Queues

A queue has one consumer. A plan does not take it from another Worker. It checks that the Worker exists and has a queue handler, that the dead letter queue exists, because the provider would silently create a missing one, and that undeliverable messages do not go round in a circle. All of this is checked again before the approval is used and right before the change is sent.

## Lifecycle rules are off

The provider's schema names no permission for reading or changing lifecycle rules, so both operations are disabled in the manifest and `r2.lifecycle` refuses with `operation_disabled`. The tests use a manifest with an invented permission.

## Migrations

`dryRunMigration` copies tables and columns into an SQLite database in memory, puts one row of nulls into each table, and runs the pending schema statements there. **Nothing here can run SQL at the provider.**

- The input has a closed schema, and policy is asked whether the caller may plan changes of the database. Both come before the provider is read.
- The report names the project, the operations it read with, the policy and grant revisions, `manifestDigest` and `evidenceClass`. `parseMigrationReport` checks its shape and digest.
- Files are named by the digest of the reviewed bytes. A changed or reordered applied migration is a conflict.
- Only `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE` and `DROP` run. Statements that change rows are counted. Everything else, such as `ATTACH`, `PRAGMA`, triggers and `CREATE TABLE ... AS`, makes the migration ineligible.
- Removing or rewriting something, which includes `INSERT ... DO UPDATE` and every `ALTER TABLE` but `ADD`, needs a test restore of the same database in the last 7 days. The proof is the caller's statement and is not checked here.
- The report says when the schema was read and when the backup was restored, because both grow old.
- `isEligible` means that an owner can be asked. It is not an approval.

The provider reports columns, types and primary keys only. Defaults, constraints, foreign keys and the columns of present indexes are unknown, so a statement can still fail there.

## Limits

No KV key or value, object, message or row can be read, written, copied or purged. Renaming a namespace is not planned, because names follow from aliases. Queue limits come from [Cloudflare's documentation](https://developers.cloudflare.com/queues/platform/limits/), read on 2026-12-24.

```bash
node --test "packages/cloudflare/test/change/storage/*.test.ts"
```

A schema rehearsal stops at the first unrecognized or failing schema statement. Any reported differences describe only the prefix reached on the local copy. An incomplete dry run remains ineligible and can never authorize a migration.
