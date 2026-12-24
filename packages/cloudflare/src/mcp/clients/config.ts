import type { Launch } from "./launch.ts";

/** Longer than the server allows itself, so that the server's own answer arrives. */
const START_SECONDS = 20;
const CALL_SECONDS = 40;

/** The content of a project's `.mcp.json` for Claude Code. */
export const claudeCodeConfig = ({ serverName, command, args, env }: Launch): string =>
  `${JSON.stringify(
    {
      mcpServers: {
        [serverName]: { type: "stdio", command, args, env, timeout: CALL_SECONDS * 1000 },
      },
    },
    null,
    2,
  )}\n`;

/** The section for Codex, for `.codex/config.toml` in a trusted project. */
export function codexConfig(launch: Launch, tools: readonly string[]): string {
  // Names and paths were checked to be plain, so a JSON string is also a TOML string.
  const list = (values: readonly string[]) =>
    `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
  if (!tools.every((tool) => /^[a-z][a-z0-9_]{0,63}$/.test(tool)))
    throw new TypeError("a tool name is not valid");
  return [
    `[mcp_servers.${launch.serverName}]`,
    `command = ${JSON.stringify(launch.command)}`,
    `args = ${list(launch.args)}`,
    "env_vars = []",
    `enabled_tools = ${list([...tools].sort())}`,
    `startup_timeout_sec = ${START_SECONDS}`,
    `tool_timeout_sec = ${CALL_SECONDS}`,
    "",
  ].join("\n");
}
