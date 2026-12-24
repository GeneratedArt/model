# Worker releases

Plans for uploading, rolling out and rolling back a Worker, for [#88](https://github.com/GeneratedArt/model/issues/88). They run through the [planner](../planner/README.md), against a fixture provider only.

```ts
const { releaseRef } = await buildRelease(context, { scopeAlias, config, configDigest, lock, commit, wranglerEnv }, { runner, store, directory });
const planner = new ChangePlanner({ kinds: workerKinds({ store, health }), ... });
await planner.plan(context, { changeKind: "worker.deploy", target, desiredSpec: { releaseRef, trafficPercent: 10 }, ... });
```

| Change             | Wanted                                     | Steps                                                                 |
| ------------------ | ------------------------------------------ | --------------------------------------------------------------------- |
| `worker.deploy`    | `{ releaseRef, trafficPercent }`           | Upload without traffic, unless it is already there. Then move traffic |
| `worker.rollback`  | `{ knownVersionAlias }`                    | All traffic to that version                                           |
| `worker.configure` | `{ observability, samplingRate, logpush }` | Log settings                                                          |

## Building

A release is one environment of one commit: modules, bindings by alias, compatibility settings, and digests of the configuration, the lockfile and the build command. Its digest names it, and every byte is checked again before it is sent.

There is one build command, `wrangler deploy --dry-run`, with a fixed environment of three variables. The `BuildRunner` that runs it is a port, and this package has only a fixture. No Wrangler was run here.

`resolveConfig` reads the parsed configuration for one environment. It refuses

- a binding of the top level that the environment leaves out, because environments do not inherit bindings;
- a variable that is named like a secret. Secrets are declared by name under `secrets.required` and never sent. The upload inherits them, and is refused if one is missing;
- an ID that is not granted in this environment, and any setting it does not know.

Routes, schedules and log settings in the file are not applied by an upload. The plan says so.

## Deploying

- Removing a binding or changing its type makes the plan `HIGH`. Production always is.
- A partial rollout is between two versions. After each change of traffic the health check must say `healthy`, or the plan stops and can be undone. Undoing restores the exact split.
- An upload cannot change Durable Object classes, so such a release is refused.

## Rolling back

Not possible, and so not planned, if the version is no longer listed, if Durable Object classes changed since, or if a namespace, bucket, database or queue it needs is gone. **Stored data, migrations, routes, schedules and secrets are never rolled back.** `force` is not used.

## Sources and assumptions

Based on Cloudflare's documentation, read on 2026-12-24: [upload metadata](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/), [inherited bindings](https://developers.cloudflare.com/workers/observability/errors/), [rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/), [gradual deployments](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/) and [environments](https://developers.cloudflare.com/workers/wrangler/environments/). Not verified:

- that the list of versions includes annotations. The published schema does not mention them. Without them an upload is reported as `unknown`;
- the file names that a Wrangler build writes;
- whether a change of log settings creates a new version.

A version is recognised by its tag. Somebody who can upload to the Worker could copy the tag onto other code.

```bash
node --test "packages/cloudflare/test/change/workers/*.test.ts"
```
