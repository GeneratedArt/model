/** Builds a throwaway Git repository so that tests never depend on the product checkout. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export class SyntheticRepo {
  readonly dir = mkdtempSync(join(tmpdir(), "repo-graph-"));
  #tick = 0;

  constructor() {
    this.git("init", "-q", "-b", "main");
  }

  git(...args: string[]): string {
    this.#tick += 1;
    const date = new Date(Date.UTC(2026, 0, 1, 0, this.#tick)).toISOString();
    return execFileSync(
      "git",
      ["-C", this.dir, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        },
      },
    ).trim();
  }

  write(files: Record<string, string>): this {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.dir, path)), { recursive: true });
      writeFileSync(join(this.dir, path), content);
    }
    return this;
  }

  remove(...paths: string[]): this {
    for (const path of paths) rmSync(join(this.dir, path));
    return this;
  }

  commit(message: string): string {
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A small platform with the same kinds of parts as the product, written for these tests. */
export const PLATFORM: Record<string, string> = {
  "workers/api/wrangler.toml": `name = "syn-api"
main = "src/index.ts"

[[d1_databases]]
binding = "DB"
database_name = "syn"

[[queues.producers]]
binding = "JOBS"
queue = "syn-jobs"

[env.production]
vars = { MODE = "production" }
`,
  "workers/api/src/index.ts": `import { Hono } from "hono";
import { pieceRoutes } from "./pieces";
const app = new Hono();
app.route("/pieces", pieceRoutes);
export default app;
`,
  "workers/api/src/guard.ts": `export function requireUser(c: any, next: any) {
  return next();
}
`,
  "workers/api/src/pieces.ts": `import { Hono } from "hono";
import { requireUser } from "./guard";
export const pieceRoutes = new Hono();
pieceRoutes.post("/:slug/preview", requireUser, async (c) => {
  await c.env.DB.prepare(\`UPDATE pieces SET seen = 1 WHERE slug = ?\`).run();
  await c.env.JOBS.send({ type: "preview", slug: c.req.param("slug") });
  return c.json({ queued: true });
});
`,
  "workers/api/migrations/0001.sql": `CREATE TABLE IF NOT EXISTS pieces (
  slug TEXT PRIMARY KEY,
  seen INTEGER NOT NULL
);
`,
  "workers/shot/wrangler.toml": `name = "syn-shot"
main = "src/index.ts"

[[queues.consumers]]
queue = "syn-jobs"
max_retries = 2
dead_letter_queue = "syn-dlq"
`,
  "workers/shot/src/index.ts": `interface PreviewJob {
  type: "preview";
  slug: string;
  cid?: string;
}
interface MintJob {
  type: "mint";
  cid: string;
}
type Job = PreviewJob | MintJob;
async function capture(job: Job) {
  const cid = job.cid;
  if (!cid) throw new Error("no cid");
  return cid;
}
export default {
  async queue(batch: { messages: { body: Job }[] }) {
    for (const m of batch.messages) await capture(m.body);
  },
};
`,
  "contracts/src/Piece.sol": `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
contract Piece {
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    function mint() external returns (uint256) {
        emit Transfer(address(0), msg.sender, 1);
        return 1;
    }
}
`,
  "contracts/test/Piece.t.sol": `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
import {Piece} from "../src/Piece.sol";
contract PieceTest {
    function test_mint() public {
        Piece piece = new Piece();
        piece.mint();
    }
}
`,
  "workers/indexer/wrangler.toml": `name = "syn-indexer"
main = "src/index.ts"
`,
  "workers/indexer/src/index.ts": `import { parseAbiItem } from "viem";
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)");
export default { async scheduled(_c: unknown, env: any) { return TRANSFER; } };
`,
};
