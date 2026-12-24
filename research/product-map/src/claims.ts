/**
 * Curated statements about the pinned website revision. Each one quotes the exact source text it
 * rests on. The build fails when a quote is absent, so a statement cannot outlive its evidence.
 *
 * This repository is public. A weakness in the product goes to its owner privately and never here.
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
  /** Names of exercise receipts, which are kept outside this repository. */
  receipts?: string[];
  /** True when inputs were synthetic, so nothing here speaks for production. */
  synthetic?: boolean;
  confidence?: "low" | "medium" | "high";
}

const API = "workers/api/src";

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
    id: "app-server-adapter",
    service: "app",
    basis: "configured",
    statement: "The Astro app is configured for server output with the Cloudflare adapter.",
    quotes: [{ path: "app/astro.config.mjs", text: 'adapter: cloudflare({ mode: "directory" })' }],
  },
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
    id: "template-has-validation-workflow",
    service: "art-template",
    basis: "configured",
    statement: "The artist template carries its own workflow for validating a bundle.",
    quotes: [
      {
        path: "templates/art-template/.github/workflows/validate-bundle.yml",
        text: "name: validate-bundle",
      },
    ],
  },
  {
    id: "renderer-reads-directory",
    service: "renderer",
    basis: "implemented",
    statement: "The renderer reads <cid>/index.html, so a bundle CID has to name a directory.",
    quotes: [{ path: "workers/renderer/src/index.ts", text: "/ipfs/${cid}/index.html`;" }],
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
    id: "contracts-registries-empty",
    service: "contracts",
    basis: "configured",
    statement: "Both Base registries record a null factory. No deployment is claimed or verified.",
    quotes: [
      { path: "contracts/deployments/8453.json", text: '"GenArtFactory": null' },
      { path: "contracts/deployments/84532.json", text: '"GenArtFactory": null' },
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
