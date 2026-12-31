# Clients

Owned by [#100](https://github.com/GeneratedArt/model/issues/100). Connects Claude Code, Codex and a local model to the [MCP server](../server/README.md) of one project. It installs nothing and changes no user configuration. It returns text that a person can put in place.

```ts
import { claudeCodeConfig, codexConfig, launchFor } from "@generatedart/cloudflare/mcp/clients";

const launch = launchFor("atlas", { node: "/opt/node/bin/node", entry: "/srv/model/server.ts" });
claudeCodeConfig(launch); // for .mcp.json
codexConfig(launch, ["get_account"]); // for .codex/config.toml in a trusted project
```

A launch is a fixed absolute command and a project name. It has no secret, no variable and no shell. A project name selects which grant the server uses. It does not create one.

## What each client can do

| Client      | How it connects                                                           | Exercised                                                            |
| ----------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Claude Code | `.mcp.json`, stdio                                                        | 2.1.358 on Linux, 2026-12-24: listed the tools, one read, one denial |
| Codex CLI   | `config.toml`, stdio                                                      | 0.180.0 on Linux, 2026-12-24: the same, with `--strict-config`       |
| Local model | [Gateway](../../../../gateway/README.md), then `runLocal` in this process | Scripted model only. No runtime and no real model was run            |
| MLX-LM      | Through the gateway                                                       | **Not tested.** Its server documentation describes no tool calls     |

Other versions are untested. To check the installed ones:

```bash
node packages/cloudflare/test/mcp/clients/real.ts
```

The exercise starts the installed clients with private temporary configs and uses a loopback fixture in place of a model. It reports `not_installed` when a binary is absent and `incomplete` when the expected listing, allowed read or policy denial is missing. The Codex exercise requires the synthetic MCP server at startup so the first turn waits for discovery.

On 2026-12-31, Codex CLI 0.172.0-alpha.2 on Linux listed the three allowed tools and returned one allowed account read and one denied read through the loopback fixture. The shell canary stayed private. Claude Code was unavailable in that environment.

## Things to know

- Claude Code gives a server the variables of its own shell. This server reads none of them. To hand over fewer, set `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1`.
- Claude Code asks for approval before it starts a server from `.mcp.json`, and Codex reads a project's configuration only when the project is trusted. Keep both.
- Claude Code may load tools only when the model searches for them. The harness turns that off.
- `enabled_tools` for Codex is a convenience. The grant decides, also for a client that ignores the list.
- Give each new request a fresh JSON-RPC ID. A cancelled request ID is retired for the current stdio session. Use the original private receipt to reconcile an uncertain operation.
- After a refusal with `retry: "later"`, wait. After `after_reading`, read the provider first. Never repeat a write by hand.

## Stages

`toolsForStage` gives the part of a tool list that a stage permits: `read_only`, `planning` or `supervised`. The supervisor puts the result into the grant. No stage includes `HIGH` or `DESTRUCTIVE` tools.

## Local models

`runLocal` offers a model the tools the connector lists at that moment. The gateway checks each proposal against the schema, and the connector then decides as for any client.

| State         | Meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| `answered`    | The model finished                                                                     |
| `unsupported` | No listed model can propose tool calls. Text is never searched for calls instead       |
| `stopped`     | `reason` says why, such as `invalid_tool_call`, `too_many_rounds` or `outcome_unknown` |

## Which way to connect

|                            | This server             | Cloudflare's remote MCP server                              | A connector in ChatGPT                                               |
| -------------------------- | ----------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| Where it runs              | On the local machine    | At Cloudflare                                               | Reached from OpenAI's servers                                        |
| Credential                 | Held by our broker      | Granted to Cloudflare's server by OAuth                     | Depends on the server it points to                                   |
| Policy, receipts, projects | Ours                    | Outside our control                                         | Outside our control                                                  |
| Tools                      | A closed, reviewed list | Broad, including code execution                             | Whatever that server offers                                          |
| Needs a public address     | No                      | No                                                          | Yes, for a server of our own                                         |
| Use                        | Default                 | Not for our projects ([why](../../../docs/architecture.md)) | Not planned ([#98](https://github.com/GeneratedArt/model/issues/98)) |

The two right-hand columns come from public descriptions. Neither was connected or tested here.
