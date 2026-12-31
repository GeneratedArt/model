# Declared infrastructure

Reviews of Wrangler configurations and of exported Terraform and Pulumi plans, for [#106](https://github.com/GeneratedArt/model/issues/106). **Nothing here asks Cloudflare, starts a program, loads a plugin or applies anything.**

```ts
const reviewer = new SourceProposer({ store, directory, authorizer, zones, pinned });
await reviewer.validate(context, configRef);
await reviewer.compare(context, { baselineRef, configRef });
await reviewer.propose(context, { configRef, text });
await new PlanInspector(ports).inspect(context, planArtifactRef);
```

Each method takes a reference that the host registered in an `IacStore`. A path, a URL or a command is not a reference. Policy is asked before the lookup, for the target, and again after the work. If the policy or the grant changed in between, there is no result. Every result has a `basis`: project, operation, policy revision and grant revision. It is part of the digest, so the same file reviewed under another policy has another digest.

## Files

`parseToml` and `parseJsonc` refuse a key that is written twice, control characters, numbers that would lose digits, more than 256 KiB and more than 32 levels. TOML dates, `inf` and `nan` are refused, because no setting takes one. Errors give the line and never the text.

## `validate`

`resolveConfig` of [`change/workers`](../workers/README.md) applies Wrangler's rules for environments, so a binding that exists at the top level but not in the chosen environment is an error. On top of that, these are errors:

- a bound KV namespace, D1 database, R2 bucket or Worker that the grant does not know in this environment
- a route outside the granted zones, or one that names another zone
- a name that belongs to another Worker
- another version of Wrangler than the pinned one
- a route pattern that Cloudflare would not take, or an unknown setting in a route
- a `preview_id` or `preview_bucket_name` that the grant does not know
- more than 50 environments, 1,000 entries in one list, 1,000 bindings with their previews, or more mistakes than are listed
- something that looks like a secret, in any environment of the file

A name in the file that looks like a key is refused as the name of a binding and shown as `(unnamed)` everywhere. So is a name with 24 or more letters and digits in a row and a digit among them, such as `notificationDeliveryQueueV2`. A diagnostic then gives the position in the list, from 0.

A route such as `*/*` must name its zone. A path with other characters than ASCII is refused; write it percent-encoded.

A queue is bound by name and is not resolved. That is a warning. So are mistakes in the other environments of the file, and a migration that deletes Durable Object classes.

## `compare` and `propose`

`compare` looks at names, types and resources, not at the values of variables. A queue without an alias and any Durable Object binding is `unknown`, and then the two are not the same.

`propose` shows changed lines with the alias of each ID that is granted. It hides lines that look like they hold a secret and masks long codes. A line of more than 1,000 characters is hidden as a whole. If the former text holds a secret or cannot be read, none of its lines is shown. `test` is a command for a person that builds the new text and sends nothing. It runs the build of the project, and nothing here starts it. Only the chosen environment is checked against the grant. If another part of the file changes too, a warning names it.

## From the file to a plan

`new ConfigurationPlanner(ports).change(context, configRef)` gives the planner what it needs for `worker.configure`: the Worker, its log settings as the file has them, and the review as the reason. The file must be valid and must set `observability.enabled`, `observability.head_sampling_rate` and `logpush`. Nothing is assumed for a missing one.

```ts
const { changeKind, target, desiredSpec, findingRef } = await configurations.change(
  context,
  configRef,
);
const { baselineRef } = await planner.baseline(context, changeKind, target);
await planner.plan(context, { changeKind, target, desiredSpec, findingRef, baselineRef });
```

This is `deploy_configuration` of [#88](https://github.com/GeneratedArt/model/issues/88). Code and bindings go up with a [release](../workers/README.md). Routes, domains and schedules are not part of it: the review names them as not applied.

## `inspect`

The export must be cleaned first, by one person, and reviewed by another. It is refused as a whole if it still holds state, variables, configuration, a marked value, or something that looks like a secret.

| Tool      | Kept fields                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terraform | `format_version`, `terraform_version`, `complete` (must be true), `errored`, `applyable`, `resource_drift`, `resource_changes` with `depends_on` added from the sources |
| Pulumi    | `steps` with `op`, `urn`, `oldState`, `newState` (type, inputs, id, dependencies), and `changeSummary`, which must fit the steps                                        |

The result names each resource, its kind, action, alias, the settings that change, those that are not known yet, and a risk. It never has a value or a provider ID. Deleting and replacing are `DESTRUCTIVE`. The plan is blocked by an unsupported type, a foreign account or zone, an ID the grant does not confirm, an account or zone that is not known yet or not given, a secret, a binding or setting that leads to something not granted or that cannot be checked, a resource that is said to stay the same but differs, a new or changed Pulumi provider, a missing or circular dependency, drift, or another version of the tool or provider.

A review is never applicable. The change is planned again with the connector's own planner. `reviewRef(review)` goes into the intent as its reason, so the digest of that plan covers the review, and with it the source and the lockfile.

### With the provider's schema

`providerSchemaDigest` names a second file that the same person reviewed: what `terraform providers schema -json` or `pulumi package get-schema` prints, cut down to the types in the plan. With it, these block the plan too: a type or setting the provider does not have, a required setting that is missing, and a value of another form. An export that shows a value the provider calls secret is refused as a whole, also if nobody marked it. That holds for unsupported types and for drift too. A value under a setting that the schema does not have blocks the plan, but nothing can say whether it is secret.

Without it, `providerSchemaDigest` is `null` in the review, and settings are listed and not judged. Terraform's schema does not name its version, so that it belongs to `providerVersion` is up to the reviewer. Pulumi's does, and must fit.

## Limits

- That two people were involved is a check for mistakes. It sees through case, spaces, a leading `@` and invisible characters, but not through a second name or look-alike letters.
- Exported plans are taken as the two people left them. A secret under an innocent name that nobody marked is not recognised in a file, nor in a plan without a provider schema. A short one in a comment is not either.
- A plan that binds a queue is blocked, because the export has only its name. So is one that binds something it also creates.
- No provider schema comes with this package. The types of single values, and numbers and choices in them, are not compared.
- `compare` depends on an inventory that the host registers. If it is incomplete, what is absent is `unknown`.
- Neither Wrangler, Terraform nor Pulumi was run. The fixtures follow their public documentation and source.

The review snapshots the stored plan or configuration record before further asynchronous authorization. Its approval, source digest, and target all come from that same snapshot.
