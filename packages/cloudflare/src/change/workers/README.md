# Worker releases

Plans for uploading, rolling out and rolling back a Worker, for [#88](https://github.com/GeneratedArt/model/issues/88). They run through the [planner](../planner/README.md), against a fixture provider only.

```ts
const { releaseRef } = await buildRelease(context, { scopeAlias, configText, lock, commit, wranglerEnv }, { runner, store, directory });
const planner = new ChangePlanner({ kinds: workerKinds({ store, health }), ... });
await planner.plan(context, { changeKind: "worker.deploy", target, desiredSpec: { releaseRef, trafficPercent: 10 }, ... });
```

| Change             | Wanted                                     | Steps                                                                 |
| ------------------ | ------------------------------------------ | --------------------------------------------------------------------- |
| `worker.deploy`    | `{ releaseRef, trafficPercent }`           | Upload without traffic, unless it is already there. Then move traffic |
| `worker.rollback`  | `{ knownVersionAlias }`                    | All traffic to that version                                           |
| `worker.configure` | `{ observability, samplingRate, logpush }` | Log settings                                                          |

## Building

A release is one environment of one commit: modules, bindings by alias, compatibility settings, and digests of the configuration, the lockfile and the build command. They are computed from the text that was read, and none is taken from the caller. Its digest names it, and every byte is checked again before it is sent.

There is one build command, `wrangler deploy --dry-run`, with a fixed environment of three variables. The `BuildRunner` that runs it is a port, and this package has only a fixture. No Wrangler was run here.

`resolveConfig` reads the parsed configuration for one environment. It refuses

- a binding of the top level that the environment leaves out, because environments do not inherit bindings;
- a variable that is named like a secret, or whose value looks like one: a URL with a password, a key file or a known kind of token. That is a safety net, not proof. Secrets are declared by name under `secrets.required` and never sent. The upload inherits them, and is refused if one is missing;
- an ID that is not granted in this environment, and any setting it does not know.

Routes, schedules and log settings in the file are not applied by an upload. The plan says so.

## Deploying

- The step that moves traffic compares the bindings of the release with those of every version that has traffic. If one is removed, changes its type or leads elsewhere, the step is `HIGH`. It also is if the bindings of such a version cannot be read: only the newest version, and one with an alias, can be. Production always is.
- `trafficPercent: 0` uploads only, or takes the traffic away from a release that has some.
- A partial rollout is between two versions. After each change of traffic the health check must say `healthy`, or the plan stops and can be undone. Undoing restores the exact split.
- `endpointHealth({ http, clock, endpoints })` is such a check. It asks the address that the owner registered for the Worker three times, without a credential, and only 2xx is healthy. No answer is `unknown`, which stops the plan too. It refuses an `http` that is not a fixture. With split traffic it cannot tell which version answered.
- An upload cannot change Durable Object classes, so such a release is refused.

## Rolling back

Not possible, and so not planned, if the version is no longer listed or not among the 100 newest, if Durable Object classes changed since, or if a namespace, bucket, database, queue or Worker it needs is gone. The plan names bindings of other types, which are not checked. All of this is asked again before the approval is used and before each step. A plan that undoes a change is the exception: it checks the state it starts from and nothing else, so the provider may refuse it. Neither a rollback nor a deployment is planned while a version that has traffic is not listed or too old, because nothing would lead back. **Stored data, migrations, routes, schedules and secrets are never rolled back.** `force` is not used.

## Sources and assumptions

Based on Cloudflare's documentation, read on 2026-12-24: [upload metadata](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/), [inherited bindings](https://developers.cloudflare.com/workers/observability/errors/), [rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/), [gradual deployments](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/) and [environments](https://developers.cloudflare.com/workers/wrangler/environments/). Not verified:

- that the settings of a Worker are those of its newest version, not of the deployed one;
- that the list of versions includes annotations. The published schema does not mention them. Without them an upload is reported as `unknown`;
- the file names that a Wrangler build writes;
- what the provider does with log settings that a request leaves out. `worker.configure` therefore refuses a Worker that has any besides the two it sets, such as `logs` or `traces`;
- whether a change of log settings creates a new version.

A version is recognised by its tag. Somebody who can upload to the Worker could copy the tag onto other code.

```bash
node --test "packages/cloudflare/test/change/workers/*.test.ts"
```

The release captures the config and lockfile text before awaiting the fixture build. It checks the artifact bytes by digest and rejects duplicate output modules. Reversible rollback is verified against the complete original traffic state in the planner journal.
