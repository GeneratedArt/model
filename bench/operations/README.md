# Operational and API verification

Issue [#34](https://github.com/GeneratedArt/model/issues/34). Shows which product routes and dependencies have verified behaviour, and which only look configured. It reads a local checkout. It never calls the product or a Cloudflare account.

```bash
pnpm test bench/operations
node bench/operations/src/cli.ts report /path/to/website
```

## Route and role matrix

Read from `GeneratedArt/website` at `363e142f` and kept in `routes.json` with file, line and blob digest. `report` compares it with the checkout and fails on a new, moved, changed or unreadable registration. All 24 mounted API routes matched when this was written.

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
| `POST /projects/:slug/preview` | 401 | yes | yes | yes | yes | yes | 401 | any |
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
