# Using the connector

Owned by [#102](https://github.com/GeneratedArt/model/issues/102). For people and coding agents who use the Cloudflare connector. **It works offline only.** Nothing here connects to Cloudflare, and no step needs a credential.

- [Tool reference](tools.md): all tools, written from their descriptors
- [Errors and answers](answers.md)
- [Decisions](decisions.md): why it is built this way
- [Clients](../../mcp/clients/README.md): Claude Code, Codex and local models

## Try it

You need Git, Node.js 22 and pnpm 10. In a new checkout:

```bash
pnpm install --frozen-lockfile
```

Run one tool on made-up data:

```bash
node packages/cloudflare/src/guide/reference/example.ts get_zone
```

It prints the input, and an outcome with `"status": "ok"` and `"evidenceClass": "synthetic"`.

Start the MCP server of the made-up project `atlas`. It waits for a client. End it with Ctrl+C.

```bash
node packages/cloudflare/src/mcp/server/synthetic.ts atlas
```

Try it with the Claude Code and Codex you have installed. This makes no inference:

```bash
node packages/cloudflare/test/mcp/clients/real.ts
```

## Reproduce the monitoring checks

```bash
pnpm test packages/cloudflare/test/signals packages/cloudflare/test/findings packages/cloudflare/test/mcp packages/cloudflare/test/supervision/autonomy packages/cloudflare/test/qualification/certification
```

These suites use synthetic providers, including for worker and queue analytics, usage, security event coverage, incident drafts and certification recovery. The [runbooks](../runbooks/README.md) explain how to handle incomplete evidence. The [transport decision](../../mcp/remote/README.md) records the requirements for considering HTTP. Local clients use stdio.

## Add a project

Each project has its own process, client configuration, grant, aliases, credentials and receipts. They share only this code. Nine projects are nine of each.

1. Choose a short project key. It is public, so it must not name a customer or an account.
2. In a private place outside the repository, let the project's owner write the grant: principal, environment, aliases, tools and an end date ([#67](https://github.com/GeneratedArt/model/issues/67)). Start with `read_only`. Provider IDs belong only there.
3. Generate the client configuration with `launchFor` and put it into that project's own checkout.
4. List the tools. You should see exactly the granted ones that work.

Steps 2 and 4 need parts that are not finished. Until then only the synthetic projects run.

Never put a token, an account ID or a zone ID into a prompt, a tool argument, a client configuration, an issue or a commit. If the client asks for one, something is wrong.

## Pinned versions

| Part                           | Version               | Tested here |
| ------------------------------ | --------------------- | ----------- |
| Node.js                        | 22                    | 22.24       |
| `@modelcontextprotocol/server` | 2.6.0                 | yes         |
| `@modelcontextprotocol/client` | 2.6.0, for tests only | yes         |
| `ajv`                          | 8.20.0                | yes         |
| Claude Code                    | not pinned            | 2.1.358     |
| Codex CLI                      | not pinned            | 0.180.0     |
| MLX-LM                         | none                  | no          |

## Change the reference

`tools.md` is generated. After a change to a descriptor or the manifest:

```bash
node packages/cloudflare/test/guide/reference/write.ts
```

A test fails while the page is out of date, when an example does not run, when a link is broken, and when a page holds something like an ID or a token. Writing documentation turns nothing on.
