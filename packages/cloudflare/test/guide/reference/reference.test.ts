import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compileSchema } from "../../../src/core/contracts/index.ts";
import {
  blockedBy,
  exampleInput,
  renderReference,
  runExample,
} from "../../../src/guide/reference/index.ts";
import { claudeCodeConfig, codexConfig, launchFor } from "../../../src/mcp/clients/index.ts";
import { RULES } from "../../../src/mcp/registry/index.ts";
import { HOST_TOOLS } from "../../../src/mcp/server/index.ts";
import { reference, TARGET } from "./write.ts";

const DIR = dirname(TARGET);
const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const pages = readdirSync(DIR).filter((name) => name.endsWith(".md"));
const read = (name: string) => readFileSync(join(DIR, name), "utf8");

test("the reference is up to date, and a new tool would make it stale", async () => {
  const page = read("tools.md");
  assert.equal(await reference(), page, "run test/guide/reference/write.ts");
  const extra = { ...HOST_TOOLS[0]!, id: "brand_new_tool" };
  assert.notEqual(await reference([...HOST_TOOLS, extra]), page);
  for (const { id } of HOST_TOOLS)
    assert.equal(page.split(`\n### ${id}\n`).length, 2, `${id} has one section`);
});

test("every example in the reference runs, and its wrong variants send nothing", async () => {
  for (const tool of HOST_TOOLS) {
    const input = exampleInput(tool);
    const good = await runExample(tool.id, input);
    assert.equal(good.outcome.status, "ok", `${tool.id}: ${good.outcome.error?.reason}`);
    assert.equal(good.outcome.provenance.evidenceClass, "synthetic");
    assert.equal(good.adapterCalls, 1);
    const required = tool.inputSchema["required"] as string[];
    const without = Object.fromEntries(Object.entries(input).slice(1));
    for (const [wrong, granted, rule] of [
      [{ ...input, projectKey: "other" }, true, "invalid_input"],
      ...(required.length > 0 ? ([[without, true, "invalid_input"]] as const) : []),
      [input, false, "not_granted"],
    ] as const) {
      const { outcome, adapterCalls } = await runExample(tool.id, wrong, { granted });
      assert.deepEqual([outcome.error?.reason, adapterCalls], [rule, 0], tool.id);
      assert.equal(outcome.provenance.requests, 0);
    }
  }
});

test("the printed inputs are the ones that were run", () => {
  const page = read("tools.md");
  for (const tool of HOST_TOOLS) {
    const section = page.split(`\n### ${tool.id}\n`)[1]!;
    const printed = /```json\n([\s\S]*?)```/.exec(section)![1]!;
    assert.deepEqual(JSON.parse(printed), exampleInput(tool));
    compileSchema(tool.inputSchema)(JSON.parse(printed));
  }
});

test("a tool that cannot run says why", () => {
  const tool = HOST_TOOLS.find((t) => t.id === "get_zone")!;
  assert.match(blockedBy(tool, () => null) ?? "", /not in the manifest/);
  assert.equal(
    blockedBy({ ...tool, enabled: false }, () => null),
    "withdrawn",
  );
  const page = renderReference({
    ...{ tools: [tool], lookup: () => null, connected: new Set<string>() },
    ...{ manifestDigest: "sha256:0", schemaRevision: "0" },
  });
  assert.match(page, /unavailable: `zones\.get` is not in the manifest/);
  assert.match(read("tools.md"), /`signals\.worker_invocations\.settings` is off/);
  assert.match(read("tools.md"), /\[get_zone\][^\n]*connected, for fixtures only/);
  assert.match(read("tools.md"), /\[deploy_configuration\][^\n]*no adapter yet/);
});

test("every rule that can stop a call is explained", () => {
  const page = read("answers.md");
  for (const rule of Object.keys(RULES)) assert.ok(page.includes(`\`${rule}\``), rule);
});

test("local links lead somewhere, also to the right heading", () => {
  let links = 0;
  for (const page of pages) {
    for (const [, target = ""] of read(page).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (target.startsWith("https://")) continue;
      const [path = "", heading] = target.split("#");
      const file = path === "" ? join(DIR, page) : join(DIR, path);
      assert.ok(existsSync(file), `${page} -> ${target}`);
      if (heading) assert.match(readFileSync(file, "utf8"), new RegExp(`\\n### ${heading}\\n`));
      links += 1;
    }
  }
  assert.ok(links > HOST_TOOLS.length);
});

test("no page holds an identifier or something like a token", () => {
  const suspicious = [
    /(?<![0-9a-f:])[0-9a-f]{32}(?![0-9a-f])/,
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/,
    /Bearer \S|api[_-]?key\s*[=:]|drive\.google|@[a-z0-9-]+\.(com|io)/i,
    /(?<![\w/@-])[A-Za-z0-9_]{40}(?![\w-])/,
  ];
  for (const page of pages) {
    // The pinned commit of the provider's public schema is the one long value that belongs.
    const text = read(page).replaceAll(/api-schemas[^`]*`[0-9a-f]{40}`/g, "");
    for (const pattern of suspicious) assert.doesNotMatch(text, pattern, page);
  }
});

test("the versions in the walkthrough are the ones in package.json", () => {
  const { dependencies, devDependencies } = JSON.parse(
    readFileSync(join(ROOT, "packages/cloudflare/package.json"), "utf8"),
  ) as Record<string, Record<string, string>>;
  const page = read("README.md");
  for (const [name, version] of Object.entries({ ...dependencies, ...devDependencies })) {
    if (version.startsWith("workspace:")) continue;
    const line = page.split("\n").find((l) => l.includes(`\`${name}\``));
    assert.ok(line?.includes(version), `${name} ${version}`);
  }
});

test("the walkthrough's commands exist, and the first one runs without any variable", async () => {
  const commands = [...read("README.md").matchAll(/^node (\S+)(.*)$/gm)];
  assert.ok(commands.length >= 4);
  for (const [, file = ""] of commands) assert.ok(existsSync(join(ROOT, file)), file);
  const [, file = "", args = ""] = commands[0]!;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [file, ...args.trim().split(" ")],
    {
      cwd: ROOT,
      env: {},
    },
  );
  const { outcome } = JSON.parse(stdout) as { outcome: { status: string } };
  assert.equal(outcome.status, "ok");
});

test("nine projects have nine configurations that share only the program", () => {
  const install = { node: "/opt/node", entry: "/srv/server.ts" };
  const names = Array.from({ length: 9 }, (_, i) => `project-${i + 1}`);
  const texts = names.flatMap((name) => {
    const launch = launchFor(name, install);
    return [claudeCodeConfig(launch), codexConfig(launch, ["get_zone"])];
  });
  assert.equal(new Set(texts).size, 18);
  names.forEach((_, i) => {
    for (const text of texts.slice(i * 2, i * 2 + 2))
      assert.deepEqual(new Set(text.match(/project-\d/g)), new Set([names[i]]));
  });
});
