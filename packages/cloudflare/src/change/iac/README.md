# Declared infrastructure

Reviews of Wrangler configurations and of exported Terraform and Pulumi plans, for [#106](https://github.com/GeneratedArt/model/issues/106). **Nothing here asks Cloudflare, starts a program, loads a plugin or applies anything.**

```ts
const reviewer = new SourceProposer({ store, directory, authorizer, zones, pinned });
await reviewer.validate(context, configRef);
await reviewer.compare(context, { baselineRef, configRef });
await reviewer.propose(context, { configRef, text });
await new PlanInspector(ports).inspect(context, planArtifactRef);
```

Each method takes a reference that the host registered in an `IacStore`. A path, a URL or a command is not a reference. Policy is asked before the lookup, for the target, and again after the work.

## Files

`parseToml` and `parseJsonc` refuse a key that is written twice, control characters, numbers that would lose digits, more than 256 KiB and more than 32 levels. TOML dates, `inf` and `nan` are refused, because no setting takes one. Errors give the line and never the text.

## `validate`

`resolveConfig` of [`change/workers`](../workers/README.md) applies Wrangler's rules for environments, so a binding that exists at the top level but not in the chosen environment is an error. On top of that, these are errors:

- a bound KV namespace, D1 database, R2 bucket or Worker that the grant does not know in this environment
- a route outside the granted zones, or one that names another zone
- a name that belongs to another Worker
- another version of Wrangler than the pinned one

A queue is bound by name and is not resolved. That is a warning.

## `inspect`

The export must be cleaned first, by one person, and reviewed by another. It is refused as a whole if it still holds state, variables, configuration, a marked value, or something that looks like a secret.

| Tool      | Kept fields                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terraform | `format_version`, `terraform_version`, `complete` (must be true), `errored`, `applyable`, `resource_drift`, `resource_changes` with `depends_on` added from the sources |
| Pulumi    | `steps` with `op`, `urn`, `oldState`, `newState` (type, inputs, id, dependencies), and `changeSummary`                                                                  |

The result names each resource, its kind, action, alias, the settings that change, those that are not known yet, and a risk. It never has a value or a provider ID. Deleting and replacing are `DESTRUCTIVE`. The plan is blocked by an unsupported type, a foreign account or zone, an ID the grant does not confirm, an account or zone that is not known yet, a secret, a missing or circular dependency, drift, or another version of the tool or provider.

A review is never applicable. The change is planned again with the connector's own planner. `reviewRef(review)` goes into the intent as its reason, so the digest of that plan covers the review, and with it the source and the lockfile.

## Limits

- Exported plans are taken as the two people left them. A secret under an innocent name that nobody marked is not recognised.
- Only names of supported resources are known, not their full provider schemas. An unknown setting is listed, not judged.
- `compare` depends on an inventory that the host registers. If it is incomplete, what is absent is `unknown`.
- Neither Wrangler, Terraform nor Pulumi was run. The fixtures follow their public documentation and source.
