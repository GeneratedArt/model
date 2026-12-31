# Render job and capture compatibility

Issue [#30](https://github.com/GeneratedArt/model/issues/30). Models the product's preview and capture path offline, and shows what a verified capture has to prove.

```bash
GART_REQUIRE_RUNNER=1 pnpm test packages/render-jobs
```

The issue suggests `adapters/render-jobs`. `adapters/` is not a workspace group, so the package lives here.

## Acknowledged is not verified

A report has two separate fields. `delivery` says what happened to the queue message. `capture` says what is known about the image. Only `assessCapture()` can return `verified`. It has no input for the acknowledgement.

A verified capture needs all of these: a versioned job, a page with status 200, a readiness signal rather than a timer, the job's token hash and bundle digest, a complete PNG of the requested size, the same bytes and metadata read back from the store, and for a mint the edition pointer read back.

| Fault                         | Result                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Missing or invalid CID, hash  | `failed`, dead letter at once                                                                                                |
| No readiness signal, deadline | `timed-out`, retried, then dead letter                                                                                       |
| Cancelled                     | `cancelled`, no pointer is written. An object can remain if the write had begun. After the pointer is written it is too late |
| Old mint job delivered late   | `unverified`, the newer pointer stays. A job names the key it may replace                                                    |
| Object lost, altered, no tags | `unverified`, no pointer is written                                                                                          |
| Duplicate delivery            | One render and one object. Evidence is read again, not assumed                                                               |
| Index error or no row changed | `unverified`, the retry continues without rendering again                                                                    |
| Browser or renderer failed    | `failed`, nothing stored                                                                                                     |

## Product mismatches

Read from `GeneratedArt/website` at `363e142f`. Paths and blob digests are in `src/observed.ts`. Nothing contacted the product, so these describe its source and not its deployment.

| #   | Finding                                                                                                                                     | Evidence             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 1   | The preview producer sends no CID. The capture throws on every attempt, although the API answered `queued: true`                            | Source, fixture      |
| 2   | The mint page asks for `hash=0xpreview`. The renderer requires hex and answers 400                                                          | Source, fixture      |
| 3   | A project without a CID gives `cid=null`, which the renderer refuses                                                                        | Source, fixture      |
| 4   | The template SDK replaces the renderer's `$ga` and sends an event that the capture does not listen for. Every capture then waits 25 seconds | Source, real browser |
| 5   | `X-Frame-Options: SAMEORIGIN` blocks the renderer inside the app's page, which has another origin. Direct capture still works               | Source, real browser |
| 6   | Relative bundle files resolve to the renderer, which serves only `/render`                                                                  | Source, fixture      |
| 7   | A 400 or 502 page can be stored and acknowledged, because the page status is not checked                                                    | Source, model        |
| 8   | An edition update that changes no row is acknowledged                                                                                       | Source, model        |

"Real browser" means local Chromium with inert fixtures and the headers from the source. It is not the product's page.

## Limits

- The job schema, output key and processor are proposals for the product. Nothing uses them there.
- The queue, store and index are fakes. They do not show how Cloudflare Queues, R2 or D1 behave.
- `MemoryLedger` is lost on restart. The next attempt then renders again. Different pixels give `OBJECT_MISMATCH` and go to review, because an existing object is never replaced.
- The readiness signal and the token hash come from the page, so artist code can state both. They show that the page cooperated, and the bundle digest and stored bytes are the parts that do not depend on it.
- The CID check covers its form only. `bundleDigest` binds the content.
- The page status in the browser test is fixed at 200 by the harness.

## Current website regression

Website revision `fe66ead270bf9e67264460c08ba24a794ff25960` includes the ad-hoc preview repair. From the pinned read-only checkout, `node --test tests/preview.test.mjs` passed 17 synthetic cases on Node 22.24.0. The producer selects the owner's project and stored bundle in one lookup and queues the resolved CID. The capture worker rejects unsuccessful navigation and a missing readiness signal for ad-hoc previews. [Preview producer](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/workers/api/src/lib/preview.ts) · [Capture consumer](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/workers/capture/src/index.ts)

The 0xpreview iframe mismatch remains in the pinned mint page. Its URL still fails the renderer's hexadecimal hash rule. The mint queue still allows a timeout fallback. The ad-hoc worker accepts an alphanumeric preliminary CID shape, leaving resolution to later stages. The model's capture tests additionally reject extra compressed bytes, nonconsecutive image chunks and an invalid end chunk. Actual browser, gateway and object-storage behaviour remain unverified. [Mint page](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/app/src/pages/mint/%5Bslug%5D.astro) · [Renderer](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/workers/renderer/src/index.ts)
