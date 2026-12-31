# Browser lab

Shared by [#24](https://github.com/GeneratedArt/model/issues/24), [#25](https://github.com/GeneratedArt/model/issues/25) and [#26](https://github.com/GeneratedArt/model/issues/26). Runs one **synthetic or approved** page in Chromium and reports what it did.

- Files come from memory. Every other request is refused and listed in `externalInputs()`. Chromium is started with a proxy that does not exist, so WebSocket, WebTransport and WebRTC lead nowhere either, and using one is listed as `network:…`. A test with listeners on this machine checks that nothing arrives.
- The page stays where it is. A navigation is refused, because it would discard the record, and is listed as `unwatched-navigation`. So is a move to a blob or blank document, which cannot be refused and which loses the inputs counted before it. Leaving while the page loads makes opening fail. A new window is closed and listed as `unwatched-window`. A work that reloads itself on purpose cannot be replayed here.
- Page errors are recorded even if the work suppresses them, for example with `window.onerror`. One the work catches with `try` is its own business. The `ResizeObserver loop` notice is ignored. An error that is not an `Error` object can be listed twice, in different words.
- One call into the page may take 30 seconds (`deadlineMs`). After that it fails, and so does every later call to that page.
- The clock is `controlled` by default: `performance.now`, `Date`, event times, animation frames and timers advance only when `toFrame` is called. `clock: "real"` leaves them alone. The choice is the caller's and belongs in the report.
- `Math.random` and random values from `crypto` are counted as `math.random` and never replaced. Hiding unseeded randomness would change the work.
- Other routes to randomness and the clock are counted too: blob addresses, `performance` marks, entries and timing, `document.timeline`, new `File` dates, `Intl.DateTimeFormat` without a date, `Temporal.Now`, and frames inside the page. Data and sandboxed frames name what they used through a separate channel. A page that looks for the browser driver's own names could forge or stop those reports, so this is for synthetic or approved works only. A worker is reported as `unwatched-worker`, because nothing inside it is seen.
- **An empty list is not proof.** The list of routes is made by hand and will miss some. CSS animations, media playback, `document.lastModified`, layout and network timing, and races between asynchronous tasks are not watched. Under the real clock, `performance.now` and event times are not reported. Repeats in fresh pages are the backstop.
- Calls that a declared library makes while its file first loads are counted apart, in `libraryStartup()`. p5 1.11.13 makes two, for internal ids. A library that saved such a value and drew with it later would escape this check, so repeats in fresh pages are still needed.
- Timers follow the HTML rule that the sixth in a chain waits at least 4 ms. A `sleep` in an `async` loop moves on once per frame at most, which is slower than in a real page.
- Frame 0 is the page after it has loaded and settled. Frame n is the state after n controlled frames.
- Pointer events are held back until `openInput()`. Chromium sent an unrequested move at (0, 0) during page load in about half of 200 runs, which would make interactive works differ between runs. CSS `:hover` is not covered.
- Screenshots are decoded, so results compare pixels and not PNG bytes.
- Adapter names are classed as `software`, `hardware` or `unknown`. Only recognised names count.
- `GL_CENSUS_SCRIPT` counts live WebGL2 objects by watching create and delete calls. `contextLost()` says whether any canvas lost its context. It does not ask why, so a feature test that releases its context on purpose, or more canvases than the browser keeps, count too. Counts and pictures after a loss are not evidence.
- `probeWebGpu` checks that a WebGPU clear is visible. With some browser options WebGPU runs and the canvas stays empty, with no error.
- `buildBoxFont` makes a font out of rectangles, so font checks need no third-party file.

`BrowserLab.launch()` returns `{ outcome: "blocked", reason }` when Playwright or Chromium is missing. Playwright is not a dependency: the lab uses a copy already on the machine (tested with 1.63.0 and Chromium 159).

**CI has no browser**, by decision of [#2](https://github.com/GeneratedArt/model/issues/2). There, the browser suites of all three benches are skipped with a `blocked` reason, and the commands exit with 3. A whole suite counts as one skip, so far more tests are missing than the number of skips suggests. A green CI run therefore says nothing about browsers, and a skip is never a pass.

This is not the admission sandbox. Chromium's own sandbox stays on and pages have no network, but unknown artwork belongs in [#23](https://github.com/GeneratedArt/model/issues/23)'s isolated runner. Only Chromium has been tested. Firefox and WebKit are not installed here.

For installed Chromium, set `GART_CHROMIUM_PATH` to its absolute executable path and point
`NODE_PATH` at the trusted Playwright installation if it is outside this checkout. Launch explicitly
enables Chromium's own sandbox and refuses options that disable it. An incompatible namespace or
sandbox reports a blocked launch.

Closed-frame tests require Chromium to load local `data:` frame documents. When a managed policy
blocks that scheme, Chromium loads an error document and those tests cannot qualify frame telemetry.
