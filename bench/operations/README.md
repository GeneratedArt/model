# Operational and API verification

Issue [#34](https://github.com/GeneratedArt/model/issues/34). Shows which product routes and dependencies have verified behaviour, and which only look configured. It reads a local checkout. It never calls the product or a Cloudflare account.

```bash
pnpm test bench/operations
node bench/operations/src/cli.ts report /path/to/website
```

## Route and role matrix

Read from `GeneratedArt/website` at `fe66ead2` and kept in `routes.json` with file, line and blob digest. `report` compares it with the checkout and fails on a new, moved, changed or unreadable registration. All 24 mounted API routes matched when this was written.

It says what the code does, not what it should do. `own` means that only the owner passes. A number is the refusal.

<!-- prettier-ignore-start -->
| Route | anonymous | collector | artist | gallery | curator | steward | service | State |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /` | yes | yes | yes | yes | yes | yes | yes | any |
| `GET /health` | yes | yes | yes | yes | yes | yes | yes | any |
| `POST /auth/github/callback` | yes | yes | yes | yes | yes | yes | yes | any |
| `POST /auth/siwe/verify` | yes | yes | yes | yes | yes | yes | yes | any |
| `POST /auth/logout` | yes | yes | yes | yes | yes | yes | yes | any |
| `GET /me` | 401 | yes | yes | yes | yes | yes | 401 | any |
| `POST /artists/apply` | 401 | yes | yes | yes | yes | yes | 401 | any |
| `GET /artists/:slug` | yes | yes | yes | yes | yes | yes | yes | any |
| `PATCH /artists/:slug` | 401 | own | own | own | yes | yes | 401 | any |
| `POST /artists/:slug/approve` | 401 | 403 | 403 | 403 | yes | yes | 401 | any |
| `POST /projects` | 401 | 403 | yes | yes | yes | yes | 401 | any |
| `GET /projects` | yes | yes | yes | yes | yes | yes | yes | any |
| `GET /projects/:slug` | yes | yes | yes | yes | yes | yes | yes | any |
| `POST /projects/:slug/submit` | 401 | own | own | own | own | own | 401 | draft |
| `POST /projects/:slug/approve` | 401 | 403 | 403 | 403 | yes | yes | 401 | review |
| `POST /projects/:slug/publish` | 403 | 403 | 403 | 403 | 403 | 403 | yes | approved, live |
| `POST /projects/:slug/archive` | 401 | own | own | own | yes | yes | 401 | any |
| `GET /projects/:slug/mint-params` | yes | yes | yes | yes | yes | yes | yes | live |
| `POST /projects/:slug/preview` | 401 | own | own | own | yes | yes | 401 | approved, live, sold_out |
| `GET /editions/:contract/:tokenId` | yes | yes | yes | yes | yes | yes | yes | any |
| `POST /editions/:id/request-physical` | 401 | own | own | own | own | own | 401 | any |
| `GET /owners/:address/editions` | yes | yes | yes | yes | yes | yes | yes | any |
| `POST /galleries` | 401 | 403 | 403 | 403 | 403 | yes | 401 | any |
| `POST /galleries/:slug/exhibitions` | 401 | own | own | own | yes | yes | 401 | any |
<!-- prettier-ignore-end -->

The other workers are not Hono route tables of this API and are not in the matrix.

## Four separate answers

| Answer       | Question                                          | Not proof of        |
| ------------ | ------------------------------------------------- | ------------------- |
| `configured` | Is it declared for this environment?              | That it exists      |
| `observed`   | Has somebody seen that it exists?                 | That it works       |
| `exercised`  | Did an operation go through it and get read back? | That it works later |
| `unknown`    | Nobody has looked. It is never shown as a pass    |                     |

`assess()` returns `ready` only when every required dependency is declared, seen to exist and has a recent exercise with observed evidence, and the health page was asked and reports no problem. An answer outside the known words counts as unknown. HTTP 200 sets `liveness` and nothing else. Synthetic evidence can never give `ready`.

**Live status of every product dependency: unknown.** No live check was run.

## Gaps found in the source

The recovery owner is a proposed role. No person has been assigned.

| Gap                                                                                                                                | Source                               | Recovery owner    |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------- |
| `/health` answers 200 with `status: "ok"` when the database query fails                                                            | `workers/api/src/index.ts`           | API operator      |
| Named environments in the api, capture, renderer and github-bot workers declare no bindings. Wrangler [does not inherit them][env] | `workers/*/wrangler.toml`            | Platform operator |
| Nothing reads `ipfs-pin-jobs`, which approval and publishing send to                                                               | `workers/*/wrangler.toml`            | Release operator  |
| Nothing reads `render-jobs-dlq`, so failed captures end there unseen                                                               | `workers/capture/wrangler.toml`      | Render operator   |
| Approval changes the project before it sends the queue message. If the send fails, the message is lost and a retry gets 409        | `workers/api/src/routes/projects.ts` | Release operator  |

The binding gap matters only if a named environment is the one deployed. A dashboard or another pipeline could also have added bindings. Someone with account access has to check.

[env]: https://developers.cloudflare.com/workers/wrangler/environments/

## Limits

- The mock applies the reviewed table. It is not the product code, so a rehearsal shows what the table implies.
- The extractor reads the syntax tree and accepts one narrow form: a top-level `const app = new Hono()` and top-level `app.method(...)` statements. Any other use of the app is reported as unresolved. So is a second import of a mounted module, in any file. Only relative imports are followed. Fallback handlers of the entry file (`notFound`, `onError`) are listed under `fallbacks` and not read. It does not look inside a guard or a helper, so a change there shows only as a changed file.
- This repository is public. Security observations about the product go to the owner in private and are not listed here.

## Pages build evidence

At website revision `fe66ead270bf9e67264460c08ba24a794ff25960`, two attempt-one builds failed and both deployments were skipped. The checked-in workflow failed at **Setup Ruby** before Pages configuration or Jekyll. GitHub's generated workflow failed at **Build with Jekyll**. Its status-reporting job succeeded. Those step conclusions came from the GitHub Actions jobs API. The log host refused the downloads, and the historical runs in #51 were unavailable via the API. The exact error and serving origin remain unknown. [Checked-in workflow run](https://github.com/GeneratedArt/website/actions/runs/51761722492) · [Generated Pages run](https://github.com/GeneratedArt/website/actions/runs/51761721179)

The checked-in workflow resolves Bundler and Jekyll from the repository root and uploads the default `_site`. The root Gemfile has no Jekyll dependency. The source config, dependency lock and pages are in `site/`. Wrangler reads `site/_site`. The offline `checkPages` fixture tests this directory mismatch, missing output, multiple publishers, base path and unsafe artifact members. In a disposable copy, Ruby 3.1.7 and Bundler 2.4.10 reproduced the root failure `bundler: command not found: jekyll`. From `site/` the unchanged lockfile required `public_suffix 7.0.5`, which requires Ruby 3.2 or newer. Ruby 3.4.6 with Bundler 2.4.10 and the same locked gems built the nested site offline with an empty base path. It produced 301 files occupying 25,904,756 apparent bytes, with `index.html`, static assets and no cached gems in the output. The scan found 69 internal targets without matching output files. A separate prefixed build still contained root-relative links. [Workflow](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/.github/workflows/jekyll.yml) · [Root Gemfile](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/Gemfile) · [Site Gemfile](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/site/Gemfile) · [Wrangler](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/wrangler.jsonc)

The proposed build-only alignment pins Ruby 3.4.6, sets Ruby setup's `working-directory` input and the Jekyll step's working directory to `site`, then sets the upload artifact path to `site/_site`. It keeps the Pages-provided base path. To verify it, build in a disposable copy using the existing site lockfile and check the assembled HTML, assets, internal links and upload root. Revert those build settings to reverse the candidate. A serving-origin decision is separate from build alignment. No product file was edited.
