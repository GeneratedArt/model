# Model gateway

Runs a request on one explicitly routed local model and returns a typed result or a typed error. Owned by [#11](https://github.com/GeneratedArt/model/issues/11).

```ts
import { FakeAdapter, Gateway } from "@generatedart/gateway";

const gateway = new Gateway({ models, adapters: [new FakeAdapter()], routes, tools, policy });
const result = await gateway.run(request, signal);
```

## Guarantees

- **Denied by default.** Without a policy function every request fails. Only an exact `true` permits. Policy is asked once per candidate model and once per offered tool, and again if the request had to queue and before every retry or fallback. A listed model that lost its permission meanwhile is passed over, like one that never had it.
- **No implicit model.** A route lists its candidates in order. Unlisted models are never used. Without `fallback: true` only the first counts, whatever the reason it cannot serve.
- **Rights and capabilities gate first.** A model runs only when it is enabled, its rights are verified, unexpired and cover the purpose, and it supports the route, operation, classification and output budget. Each refusal names its reason. A descriptor with a missing or malformed field is refused, because such a field could pass a later check.
- **Hosted inference is off.** It needs `hosted: "enabled"`, public data, an explicit route entry and policy approval. No hosted adapter ships here. Only `in_process` and `loopback` count as local.
- **Requests are copied and checked first.** Unknown properties are refused. Message content is plain text. Each route accepts only its own operations, so an image never reaches a text route.
- **Tool calls are proposals.** Requests name registered tools. A call is returned only if that tool was offered and its arguments fit a schema that is closed at every depth. The gateway never executes one.
- **Context is checked before dispatch.** Prompt plus reserved output must fit both the request's limit and the runtime's configured context, because runtimes may truncate silently.
- **Failures stay visible.** Every attempt is listed, and so is every listed model that was ruled out. Only interrupted streams, unavailable runtimes and transient faults are retried, within `maxAttempts`, and never after text was streamed to the caller.
- **One deadline** covers queueing, counting and all attempts, even if the runtime ignores cancellation. Its slot is then free, although the runtime may still be working, so its real load can exceed `concurrency`. A finished answer waits at most one second for trailing usage.
- **Output is bounded.** Text and tool arguments together stop at 8 MiB, as does any single streamed event.
- **No content in errors or events.** `onEvent` receives counts, timings, identifiers and codes for telemetry (#15).

`runtime` and `weightsDigest` in a result repeat what the operator configured. The adapter checks only that the runtime names the expected model.

`evidenceClass` is `synthetic` for every fake adapter result. Such results never support a claim about a real model.

## Error codes

| Code                                                                       | Meaning                                       | Retried       |
| -------------------------------------------------------------------------- | --------------------------------------------- | ------------- |
| `invalid_request`, `unknown_tool`                                          | The caller's request is wrong                 | no            |
| `policy_denied`, `no_route`                                                | Nothing eligible. See `rejections`            | no            |
| `context_overflow`                                                         | Too long. The next listed model is considered | no            |
| `overloaded`                                                               | The adapter's queue is full                   | no            |
| `model_unavailable`, `stream_interrupted`, `adapter_failure` (`transient`) | Runtime trouble                               | within budget |
| `malformed_response`, `output_limit`, `invalid_tool_call`                  | Untrusted output was rejected                 | no            |
| `deadline_exceeded`, `cancelled`                                           | Stopped                                       | no            |

## Integration points

- **Policy (#4)** — pass a `PolicyPort`. Operations are `model.invoke`, `model.invoke_hosted` and `tool.propose`. Resources are `model:<id>` and `tool:<name>`.
- **Rights (#7)** — `ModelRights` holds the outcome of a rights decision and `basis` its digest. The gateway does not judge licences.
- **Runtimes** — see [docs/runtimes.md](docs/runtimes.md).
- **Time** — pass a `VirtualClock` to test timing exactly. Never use it to produce measurements.
