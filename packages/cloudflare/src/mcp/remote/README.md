# Decision: no HTTP server for now

Owned by [#98](https://github.com/GeneratedArt/model/issues/98). Status: proposed on 2026-12-24, needs independent review.

**Streamable HTTP is not implemented. [stdio](../server/README.md) stays the only way in.** This directory has no code on purpose.

## Why

- Nobody needs it yet. Claude Code, Codex and the local loop all start the server as a child process ([clients](../clients/README.md)). No issue names a client that would need HTTP.
- With stdio, the host fixes the project and the principal before the first message. Over HTTP each request would have to prove both. That needs an authorization server, and this programme may not host one.
- The identity and approval parts that it would rest on (#67, #72, #74, #75) are not merged.
- It would add a listener that can be reached by a web page through DNS rebinding, in exchange for no new ability.

## What the SDK does and does not do

Measured in process with `@modelcontextprotocol/server` 2.6.0, without a socket. [The test](../../../test/mcp/remote/remote.test.ts) repeats it, so an update of the SDK that changes an answer fails a check.

| Question                                                    | `createMcpHandler` alone                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- |
| Does it refuse a foreign `Origin` or `Host`?                | No. The SDK has separate helpers for both, which the host has to call      |
| Does it check a bearer token or its audience?               | No. It runs the tool, and passes on only what the host says it verified    |
| Does a session ID mean anything?                            | No. A made-up one is ignored                                               |
| Does it limit the size of a request?                        | Yes, with `413`. The default is 4 MiB, against 1 MiB for our stdio server  |
| Does it limit rate, time or concurrency for each principal? | It has no option for it. Only subscriptions have a limit, for all together |

So an endpoint made of the handler alone would run tools for anybody who can reach it.

## When to look again

When there is a named client that cannot start a process, an owner who agrees to host it, and the parts above are merged.

## What it would then need

In this order, each before a tool, a credential or a provider is touched:

1. An exact list of `Host` and `Origin` values. Anything else is refused.
2. A token for exactly this server, from the standard MCP authorization flow. A token for another audience is refused. It is never passed on to Cloudflare or anywhere else.
3. A context made by the host from the verified principal and their project grant. Nothing in the request can name a project, a role or an environment.
4. Limits for each principal on size, rate, time and concurrent calls.
5. The same `Connector` as stdio, so that policy, approvals and receipts are the same.

Long work gets a job reference. Reading or cancelling a job needs the same principal, project and a grant that is still valid. The reference or a session ID alone gives nothing. A job ends with its grant, its cancellation is stored, and a reconnect never brings back an approval that was used.

Tests before it may be merged: a foreign origin and host, a replayed request, a token for another audience, a token passed on, a job of another session, an expired job, a cancellation, a reconnect, a request that is too large, and a grant that ends during a job. All need to show that no provider was asked.

## Not verified

The MCP specification site cannot be reached from this environment. The requirements for `Origin`, audience and token passthrough come from search results of 2026-12-24 and from the documentation in the SDK. Read the specification itself before building this.
