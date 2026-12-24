/**
 * Curated statements about the pinned website revision. Each one quotes the exact source text it
 * rests on. The build fails when a quote is absent, so a statement cannot outlive its evidence.
 */
export type Basis =
  | "documented"
  | "implemented"
  | "configured"
  | "observed"
  | "exercised"
  | "conflicting"
  | "unknown";

export interface Quote {
  path: string;
  text: string;
}

export interface Statement {
  id: string;
  service: string;
  basis: Basis;
  statement: string;
  quotes: Quote[];
  /** Exercise receipts under fixtures/evidence. */
  receipts?: string[];
  /** True when inputs were synthetic, so nothing here speaks for production. */
  synthetic?: boolean;
  confidence?: "low" | "medium" | "high";
}

const API = "workers/api/src";
const TEMPLATE = "templates/art-template";

export const SERVICES = [
  "site",
  "app",
  "api",
  "github-bot",
  "indexer",
  "renderer",
  "capture",
  "contracts",
  "art-template",
  "deployment",
] as const;

export const STATEMENTS: Statement[] = [
  // ---------------------------------------------------------------- site and app
  {
    id: "site-pages-doc-conflict",
    service: "site",
    basis: "conflicting",
    statement:
      "Prose says the public site is on Cloudflare Pages. The only workflow deploys to GitHub Pages, and wrangler.jsonc configures Workers static assets.",
    quotes: [
      { path: "docs/architecture.md", text: "| Public site | Jekyll → Cloudflare Pages |" },
      { path: ".github/workflows/jekyll.yml", text: "name: Deploy to GitHub Pages" },
      { path: "wrangler.jsonc", text: '"directory": "site/_site"' },
    ],
  },
  {
    id: "site-root-build-fails",
    service: "site",
    basis: "conflicting",
    statement:
      "The Pages workflow runs `bundle exec jekyll build` at the repository root, but the root Gemfile declares no gems and the Jekyll source lives in site/.",
    quotes: [
      { path: ".github/workflows/jekyll.yml", text: "run: bundle exec jekyll build --baseurl" },
      { path: "Gemfile", text: '# gem "rails"' },
      { path: "site/Gemfile", text: 'gem "jekyll", "~> 3.8.7"' },
    ],
  },
  {
    id: "site-sync-schema-conflict",
    service: "site",
    basis: "conflicting",
    statement:
      "The D1 snapshot script selects columns such as projects.mint_price_wei and galleries.active that the only migration does not create.",
    quotes: [
      { path: "scripts/sync-d1-to-jekyll.mjs", text: "p.mint_price_wei, p.royalty_bps" },
      { path: "scripts/sync-d1-to-jekyll.mjs", text: "FROM galleries WHERE active = 1" },
      { path: "workers/api/migrations/0001_init.sql", text: "price_wei        TEXT NOT NULL," },
    ],
  },
  {
    id: "site-seed-live-without-contract",
    service: "site",
    basis: "conflicting",
    statement:
      "Seed content presents a project as live on Base while both deployment registries are empty. Seed content is not deployment evidence.",
    quotes: [
      { path: "site/_projects/field-notes.md", text: "status: live" },
      { path: "contracts/deployments/8453.json", text: '"GenArtFactory": null' },
    ],
  },
  {
    id: "app-server-adapter",
    service: "app",
    basis: "configured",
    statement: "The Astro app is configured for server output with the Cloudflare adapter.",
    quotes: [{ path: "app/astro.config.mjs", text: 'adapter: cloudflare({ mode: "directory" })' }],
  },
  {
    id: "app-mint-not-implemented",
    service: "app",
    basis: "implemented",
    statement: "The mint page has no wallet or mint call. The handler is a TODO.",
    quotes: [
      {
        path: "app/src/pages/mint/[slug].astro",
        text: "// TODO: wagmi + WalletConnect, call mint() on `mintParams.contract`.",
      },
    ],
  },
  {
    id: "app-preview-hash-rejected",
    service: "app",
    basis: "exercised",
    synthetic: true,
    statement:
      "The mint page embeds the renderer with hash=0xpreview. The renderer accepts only hexadecimal hashes and answers 400.",
    quotes: [
      { path: "app/src/pages/mint/[slug].astro", text: "&hash=0xpreview" },
      { path: "workers/renderer/src/index.ts", text: "if (!/^0x[0-9a-fA-F]{2,66}$/.test(hash))" },
    ],
    receipts: ["renderer"],
  },
  // ---------------------------------------------------------------- api
  {
    id: "api-hono-worker",
    service: "api",
    basis: "implemented",
    statement: "The API is a Hono Worker over D1, two KV namespaces, R2 and two queue producers.",
    quotes: [
      {
        path: `${API}/index.ts`,
        text: "const app = new Hono<{ Bindings: Env; Variables: Variables }>();",
      },
      { path: `${API}/lib/env.ts`, text: "RENDER_QUEUE: Queue;" },
    ],
  },
  {
    id: "api-production-bindings-missing",
    service: "api",
    basis: "configured",
    statement:
      "The production environment declares only a var and a route. Wrangler does not inherit D1, KV, R2, queue or var settings into named environments, so a production deploy from this file would lack them.",
    quotes: [
      {
        path: "workers/api/wrangler.toml",
        text: '[env.production]\nvars = { ENVIRONMENT = "production" }',
      },
    ],
  },
  {
    id: "api-single-curator-approval",
    service: "api",
    basis: "exercised",
    synthetic: true,
    statement:
      "One account with the curator role moves a project from review to approved, including a project it owns as artist. No source revision is recorded.",
    quotes: [
      {
        path: `${API}/routes/projects.ts`,
        text: 'projectRoutes.post("/:slug/approve", requireRole("curator")',
      },
    ],
    receipts: ["api"],
  },
  {
    id: "api-publish-not-idempotent",
    service: "api",
    basis: "exercised",
    synthetic: true,
    statement:
      "Repeating an identical publish call enqueues a second message, and publishing while live replaces the stored bundle CID although the contract CID has no setter.",
    quotes: [
      {
        path: `${API}/routes/projects.ts`,
        text: 'if (project.status !== "approved" && project.status !== "live") {',
      },
    ],
    receipts: ["api"],
  },
  {
    id: "api-preview-job-has-no-cid",
    service: "api",
    basis: "exercised",
    synthetic: true,
    statement:
      "The preview job the API enqueues has no cid field. The capture consumer throws when cid is absent, so a queued preview never proves a screenshot.",
    quotes: [
      { path: `${API}/routes/projects.ts`, text: 'type: "preview",' },
      { path: "workers/capture/src/index.ts", text: "if (!cid) throw new Error(" },
    ],
    receipts: ["api"],
  },
  {
    id: "api-small-price-orphans-repo",
    service: "api",
    basis: "exercised",
    synthetic: true,
    statement:
      "A price below 1e-6 ETH reaches BigInt in exponent notation and throws after the GitHub repository was created, leaving a repository without a project row.",
    quotes: [
      {
        path: `${API}/routes/projects.ts`,
        text: 'const [whole, frac = ""] = String(eth).split(".");',
      },
    ],
    receipts: ["api"],
  },
  {
    id: "api-physical-uses-cached-owner",
    service: "api",
    basis: "exercised",
    synthetic: true,
    statement:
      "A physical edition request is authorised from the D1 owner cache alone. It makes no chain read and no rights check.",
    quotes: [
      {
        path: `${API}/routes/editions.ts`,
        text: "user.wallet_address.toLowerCase() !== edition.owner_address.toLowerCase()",
      },
    ],
    receipts: ["api"],
  },
  // ---------------------------------------------------------------- github app
  {
    id: "bot-no-delivery-deduplication",
    service: "github-bot",
    basis: "exercised",
    synthetic: true,
    statement: "Two deliveries with the same delivery ID each call the publish endpoint.",
    quotes: [
      {
        path: "workers/github-bot/src/index.ts",
        text: 'const event = c.req.header("x-github-event") ?? "unknown";',
      },
    ],
    receipts: ["github-bot"],
  },
  {
    id: "bot-release-ignores-review",
    service: "github-bot",
    basis: "exercised",
    synthetic: true,
    statement:
      "For a signed release event the bot calls publish without checking the validation result, tag target or repository owner, including after a recorded validation failure. The API then refuses any project whose status is not approved or live. That approval names no revision, so an approved project can publish content that nobody reviewed.",
    quotes: [
      {
        path: "workers/github-bot/src/index.ts",
        text: 'if (!repoName?.startsWith("art-")) return { skipped: "not_art_repo" };\n  const slug = repoName.slice(4);\n  const tag',
      },
      {
        path: `${API}/routes/projects.ts`,
        text: 'if (project.status !== "approved" && project.status !== "live") {',
      },
    ],
    receipts: ["github-bot"],
  },
  {
    id: "bot-merge-flow-conflict",
    service: "github-bot",
    basis: "conflicting",
    statement:
      "Prose says a merged pull request makes the bot tag the release and enqueue pinning. The handler only acknowledges pull_request events.",
    quotes: [
      { path: "docs/architecture.md", text: "GitHub Bot Worker receives `pull_request.merged`" },
      {
        path: "workers/github-bot/src/index.ts",
        text: 'return c.json({ received: "pull_request", action: payload.action });',
      },
    ],
  },
  {
    id: "review-policy-conflict",
    service: "github-bot",
    basis: "conflicting",
    statement:
      "Prose requires 2-of-5 curator review. Branch protection requests one approval from any listed code owner.",
    quotes: [
      { path: "docs/architecture.md", text: "→ 2-of-5 curator review" },
      { path: `${API}/lib/github-app.ts`, text: "required_approving_review_count: 1," },
    ],
  },
  {
    id: "required-check-name-conflict",
    service: "github-bot",
    basis: "conflicting",
    confidence: "medium",
    statement:
      "Branch protection requires a check named validate-bundle. That is the workflow name. The workflow's only job is named validate, and GitHub reports Actions checks under the job name.",
    quotes: [
      { path: `${API}/lib/github-app.ts`, text: 'contexts: ["validate-bundle"],' },
      { path: `${TEMPLATE}/.github/workflows/validate-bundle.yml`, text: "jobs:\n  validate:" },
    ],
  },
  // ---------------------------------------------------------------- template
  {
    id: "template-fails-own-validator",
    service: "art-template",
    basis: "exercised",
    statement:
      "The unmodified artist template fails its own static validator for three independent reasons: Math.random text in shipped files, an HTML comment quoting a remote script tag, and vendor/README.md.",
    quotes: [
      { path: `${TEMPLATE}/validate.config.json`, text: '"Math\\\\.random",' },
      { path: `${TEMPLATE}/src/ga-sdk.js`, text: "Math.floor(Math.random() * 16).toString(16)" },
    ],
    receipts: ["release-template"],
  },
  {
    id: "template-release-workflow-invalid",
    service: "art-template",
    basis: "exercised",
    statement:
      "The release workflow is not a valid workflow. Unindented lines in the release notes end the script and become unknown top-level keys, which actionlint rejects.",
    quotes: [
      {
        path: `${TEMPLATE}/.github/workflows/release.yml`,
        text: 'metadata_cid: ${{ steps.pin.outputs.metadata_cid }}\nrelease: ${{ steps.tag.outputs.tag }}"',
      },
    ],
    receipts: ["release-template"],
  },
  {
    id: "template-pins-zip-file",
    service: "art-template",
    basis: "exercised",
    synthetic: true,
    statement:
      "The pin script uploads one ZIP file to one provider and reuses its CID as the metadata CID. The second provider named in prose is never contacted.",
    quotes: [
      { path: `${TEMPLATE}/.github/scripts/pin.mjs`, text: "const metadataCid = bundleCid;" },
      { path: "docs/architecture.md", text: "| IPFS pin | Pinata + web3.storage (failover) |" },
    ],
    receipts: ["release-pin"],
  },
  // ---------------------------------------------------------------- renderer and capture
  {
    id: "renderer-needs-directory-cid",
    service: "renderer",
    basis: "exercised",
    synthetic: true,
    statement:
      "The renderer requests /ipfs/<cid>/index.html. A CID that names a ZIP file has no such path and yields 502.",
    quotes: [{ path: "workers/renderer/src/index.ts", text: "/ipfs/${cid}/index.html`;" }],
    receipts: ["renderer"],
  },
  {
    id: "renderer-breaks-relative-assets",
    service: "renderer",
    basis: "exercised",
    synthetic: true,
    statement:
      "The renderer serves only index.html and adds no base element. The template's relative scripts resolve to the renderer origin and return 404, so a multi-file bundle does not load.",
    quotes: [
      { path: "workers/renderer/src/index.ts", text: 'if (url.pathname !== "/render") {' },
      { path: `${TEMPLATE}/index.html`, text: '<script src="./src/ga-sdk.js"></script>' },
    ],
    receipts: ["renderer"],
  },
  {
    id: "renderer-preview-signal-conflict",
    service: "capture",
    basis: "exercised",
    synthetic: true,
    statement:
      "Capture waits for a ga:preview message. The template SDK replaces the injected $ga and dispatches a ga:preview-ready event instead, so capture falls back to its timer.",
    quotes: [
      {
        path: "workers/capture/src/index.ts",
        text: 'if ((e.data as any)?.type === "ga:preview") resolve();',
      },
      {
        path: `${TEMPLATE}/src/ga-sdk.js`,
        text: 'self.dispatchEvent(new CustomEvent("ga:preview-ready"));',
      },
    ],
    receipts: ["renderer"],
  },
  {
    id: "capture-mint-job-has-no-producer",
    service: "capture",
    basis: "conflicting",
    statement:
      "Capture accepts mint jobs and prose shows the indexer path feeding it. The only RENDER_QUEUE producer sends preview jobs, and the indexer has no queue binding.",
    quotes: [
      {
        path: "workers/capture/src/index.ts",
        text: "{ type: 'mint', contract, token_id, cid, hash }",
      },
      { path: `${API}/routes/projects.ts`, text: "await c.env.RENDER_QUEUE.send({" },
    ],
  },
  // ---------------------------------------------------------------- indexer
  {
    id: "indexer-replay-inflates-count",
    service: "indexer",
    basis: "exercised",
    synthetic: true,
    statement:
      "Replaying a block range increments minted_count again for every mint log. Edition rows do not duplicate, so the count and the rows diverge.",
    quotes: [
      {
        path: "workers/indexer/src/index.ts",
        text: "SET minted_count = minted_count + 1 WHERE id = ?",
      },
    ],
    receipts: ["indexer"],
  },
  {
    id: "indexer-ignores-reorgs",
    service: "indexer",
    basis: "exercised",
    synthetic: true,
    statement:
      "The watermark is a block number at the chain head with no block hash. After a two-block reorganisation the cache keeps orphaned owners.",
    quotes: [
      {
        path: "workers/indexer/src/index.ts",
        text: "await env.INDEXER_STATE.put(stateKey, to.toString());",
      },
    ],
    receipts: ["indexer"],
  },
  {
    id: "indexer-overwrites-token-hash",
    service: "indexer",
    basis: "exercised",
    synthetic: true,
    statement:
      "A failed tokenHashes read is stored as 0x and overwrites a previously correct hash on replay.",
    quotes: [{ path: "workers/indexer/src/index.ts", text: 'return "0x";' }],
    receipts: ["indexer"],
  },
  {
    id: "indexer-not-chain-aware",
    service: "indexer",
    basis: "exercised",
    synthetic: true,
    statement:
      "The client is fixed to Base mainnet, and neither the watermark key nor the edition ID contains the chain ID, although CHAIN_ID is a variable.",
    quotes: [
      { path: "workers/indexer/src/index.ts", text: "createPublicClient({ chain: base," },
      {
        path: "workers/indexer/src/index.ts",
        text: "const stateKey = `last_block:${env.FACTORY_ADDRESS}`;",
      },
    ],
    receipts: ["indexer"],
  },
  {
    id: "indexer-placeholder-factory",
    service: "indexer",
    basis: "configured",
    statement:
      "The configured factory address is the zero address. No contract is being indexed on this evidence.",
    quotes: [
      {
        path: "workers/indexer/wrangler.toml",
        text: 'FACTORY_ADDRESS = "0x0000000000000000000000000000000000000000"',
      },
    ],
  },
  {
    id: "indexer-registry-doc-conflict",
    service: "indexer",
    basis: "conflicting",
    statement:
      "Prose says the indexer reads the deployment registry file on cold start. The code reads only the FACTORY_ADDRESS variable.",
    quotes: [
      {
        path: "contracts/deployments/README.md",
        text: "The indexer worker reads `contracts.GenArtFactory`",
      },
      { path: "workers/indexer/src/index.ts", text: "address: env.FACTORY_ADDRESS as Hex," },
    ],
  },
  {
    id: "indexer-backfill-unauthenticated",
    service: "indexer",
    basis: "implemented",
    statement:
      "The backfill endpoint has no authentication check and moves the watermark to the requested end block.",
    quotes: [{ path: "workers/indexer/src/index.ts", text: 'if (url.pathname === "/backfill") {' }],
  },
  // ---------------------------------------------------------------- contracts
  {
    id: "contracts-do-not-compile-as-configured",
    service: "contracts",
    basis: "exercised",
    statement:
      "GenArtFactory does not compile with solc 0.8.24 under the committed foundry.toml. The compiler reports stack too deep, so the committed test command runs no test.",
    quotes: [
      { path: "contracts/foundry.toml", text: "optimizer = true\noptimizer_runs = 200" },
      { path: "contracts/src/GenArtFactory.sol", text: "function createProject(" },
    ],
    receipts: ["contracts-build"],
  },
  {
    id: "contracts-tests-pass-with-via-ir",
    service: "contracts",
    basis: "exercised",
    statement:
      "With the via-IR pipeline forced on the command line, all nine existing tests pass. That is not the committed configuration.",
    quotes: [
      { path: "contracts/test/GenArtProject.t.sol", text: "contract GenArtProjectTest is Test {" },
    ],
    receipts: ["contracts-build"],
  },
  {
    id: "contracts-erc721-incomplete",
    service: "contracts",
    basis: "conflicting",
    statement:
      "supportsInterface reports the ERC-721 interface ID. The contract declares no approve, setApprovalForAll, getApproved, isApprovedForAll or safeTransferFrom.",
    quotes: [
      { path: "contracts/src/GenArtProject.sol", text: "id == 0x80ac58cd || // ERC-721" },
      {
        path: "contracts/src/GenArtProject.sol",
        text: "is a minimal-but-valid ERC-721-shaped contract usable in Foundry tests.",
      },
    ],
  },
  {
    id: "contracts-registries-empty",
    service: "contracts",
    basis: "configured",
    statement: "Both Base registries record a null factory. No deployment is claimed or verified.",
    quotes: [
      { path: "contracts/deployments/8453.json", text: '"GenArtFactory": null' },
      { path: "contracts/deployments/84532.json", text: '"GenArtFactory": null' },
    ],
  },
  // ---------------------------------------------------------------- deployment
  {
    id: "deploy-workflows-missing",
    service: "deployment",
    basis: "conflicting",
    statement:
      "Prose names deploy-workers, build-site and test-contracts workflows. The revision contains only jekyll.yml, so worker deployment and contract tests have no automation here.",
    quotes: [
      { path: "wrangler.jsonc", text: "separately by .github/workflows/deploy-workers.yml." },
      { path: "CONTRIBUTING.md", text: "`test-contracts.yml` for Solidity" },
    ],
  },
  {
    id: "deploy-steward-relayer-not-implemented",
    service: "deployment",
    basis: "conflicting",
    statement:
      "Prose describes a steward relayer that signs factory.createProject. The variable is declared but no code reads it, and the queue that would drive it has no consumer.",
    quotes: [
      { path: "docs/architecture.md", text: "→ Steward relayer signs factory.createProject(...)" },
      { path: `${API}/lib/env.ts`, text: "STEWARD_RELAYER_PRIVATE_KEY?: string;" },
    ],
  },
  {
    id: "default-config-names-live-looking-resources",
    service: "deployment",
    basis: "configured",
    statement:
      "The API's default configuration names a Worker, a D1 database and two KV namespaces with concrete IDs, so a deploy without --env would target them. The same names and IDs in GeneratedArt/platform are listed in website-vs-platform.json, because evidence does not cross projects.",
    quotes: [
      { path: "workers/api/wrangler.toml", text: 'name = "generatedart-api"' },
      {
        path: "workers/api/wrangler.toml",
        text: 'database_id = "6c83d3f6-b3be-4e8d-9be2-a3274ad24e2a"',
      },
      { path: "workers/api/wrangler.toml", text: 'id = "4c07b557b1b64e9dbe4b76427328c54a"' },
      { path: "workers/api/wrangler.toml", text: 'id = "071e1e836716455d9e30fd37389c03fa"' },
    ],
  },
  {
    id: "production-state-unknown",
    service: "deployment",
    basis: "unknown",
    statement:
      "No production evidence was collected. Whether any site, Worker, queue, database or contract is live is unknown.",
    quotes: [],
  },
];
