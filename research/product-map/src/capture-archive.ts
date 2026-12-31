/** Explicit read-only acquisition of selected source blobs through the configured GitHub CLI. */
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { parseArgs } from "node:util";
import { readGitHubArchive, type GitHubReadPort } from "../../../packages/repo-graph/src/index.ts";
import { isPlainObject } from "../../../packages/contracts/src/index.ts";

const gh = promisify(execFile);
const allowed = new Map([
  ["GeneratedArt/website", 729939093],
  ["GeneratedArt/platform", 1219002684],
]);
export const architecturePath = (path: string) =>
  /(^README\.md$|^\.replit$|^(?:site\/)?_config[\w.-]*\.ya?ml$|(^|\/)(wrangler\.(toml|jsonc)|astro\.config\.mjs|package\.json)$|^\.github\/workflows\/[^/]+\.ya?ml$|^docs\/(?:architecture|release\/commerce-contract|design\/artist-systems\/HANDOFF)\.md$|^workers\/[^/]+\/(?:src\/(?:index|routes\/(?:projects|consent|prints|editions)|schema)\.ts|migrations\/[^/]+\.sql)$|^contracts\/(?:src\/[^/]+\.sol|deployments\/8453\.json)$)/u.test(
    path,
  );

async function get(path: string): Promise<Record<string, unknown>> {
  try {
    const { stdout } = await gh("gh", ["api", "--method", "GET", path], {
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!isPlainObject(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new Error("github_source_unavailable");
  }
}

const connector: GitHubReadPort = {
  async repository(name) {
    const result = await get(`repos/${name}`);
    if (
      result["private"] !== false ||
      typeof result["id"] !== "number" ||
      result["full_name"] !== name
    ) {
      throw new Error("product_repository_unverified");
    }
    return { repository: name, id: result["id"] };
  },
  async tree(pin) {
    const commit = await get(`repos/${pin.repository}/git/commits/${pin.revision}`);
    const tree = commit["tree"],
      metadata = commit["committer"];
    if (
      commit["sha"] !== pin.revision ||
      !isPlainObject(tree) ||
      typeof tree["sha"] !== "string" ||
      !/^[a-f0-9]{40}$/u.test(tree["sha"]) ||
      !isPlainObject(metadata) ||
      typeof metadata["date"] !== "string"
    ) {
      throw new Error("product_revision_unverified");
    }
    const listing = await get(`repos/${pin.repository}/git/trees/${tree["sha"]}?recursive=1`);
    if (
      listing["truncated"] !== false ||
      listing["sha"] !== tree["sha"] ||
      !Array.isArray(listing["tree"])
    ) {
      throw new Error("product_tree_incomplete");
    }
    const entries = listing["tree"].flatMap((record: unknown) =>
      isPlainObject(record) &&
      record["type"] === "blob" &&
      ["100644", "100755"].includes(String(record["mode"])) &&
      typeof record["path"] === "string" &&
      typeof record["sha"] === "string" &&
      typeof record["size"] === "number"
        ? [
            {
              path: record["path"],
              blob: record["sha"],
              size: record["size"],
              kind: "file" as const,
            },
          ]
        : [],
    );
    return { revision: pin.revision, committedAt: metadata["date"], truncated: false, entries };
  },
  async blob(pin, sha) {
    const body = await get(`repos/${pin.repository}/git/blobs/${sha}`);
    if (
      body["sha"] !== sha ||
      body["encoding"] !== "base64" ||
      typeof body["content"] !== "string"
    ) {
      throw new Error("product_blob_unverified");
    }
    return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(body["content"], "base64"),
    );
  },
};

const { values } = parseArgs({
  options: { repository: { type: "string" }, revision: { type: "string" } },
});
const id = allowed.get(values.repository ?? "");
if (id === undefined || values.repository === undefined || values.revision === undefined) {
  throw new Error("give an approved GeneratedArt product repository and complete revision");
}
console.log(
  JSON.stringify(
    await readGitHubArchive(
      connector,
      {
        id,
        repository: values.repository,
        revision: values.revision,
      },
      architecturePath,
    ),
  ),
);
