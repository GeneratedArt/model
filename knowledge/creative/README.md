# Creative coding method cards

32 short, checkable descriptions of methods used in generative art, over 15 families. Owned by [#20](https://github.com/GeneratedArt/model/issues/20).

**Status: no card has been independently reviewed.** `reviews.json` is empty, so `query({ approvedOnly: true })` returns nothing.

```ts
import { loadLibrary } from "@generatedart/creative-library";

const library = loadLibrary();
library.query({ text: "loading", library: { name: "p5", version: "2.4.0" } });
library.query({ target: "webgpu-wgsl", browser: { name: "chrome", version: "120" } });
```

## What a card holds

[`src/card.ts`](src/card.ts) is the interface. A card has its history, specification, parameter domains, complexity, precision, expected behaviour, failure cases, limitations, sources, oracle and a proposed fixture. Unknown properties, missing fields and unknown sources are refused.

| Part             | Rule                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `implementation` | `tested` means a local example passes an oracle here. `specified` means it was only described.                                                                      |
| `oracle`         | States why it is independent of the example, and names a realistic mistake that it rejects.                                                                         |
| `sources`        | A `history` source shows influence only and can never be a card's sole support.                                                                                     |
| `versions`       | Statements that hold for some versions of a library. A query without a version gets all of them and a warning.                                                      |
| `needs`          | Browser features beyond those of the target. WebGL and WebGPU targets add their own. Support comes from MDN data of 2026-12-17, with partial support kept separate. |
| `fixture`        | Always `proposed`. Building fixtures belongs to the issues for each renderer.                                                                                       |

## Evidence

31 cards have an example in [`src/examples`](src/examples), written here, and an oracle in [`src/oracles.ts`](src/oracles.ts). The tests run each oracle twice: the example must pass and a broken variant must fail. `p5-asset-loading` is described only, because it needs a browser.

Expected values for the p5, three.js and Oklab cards were printed by p5 2.4.0, three 0.188.0 and color.js 0.6.1. Those packages are not dependencies here.

**The examples run in Node.** No GLSL, WGSL, canvas or SVG was run, so no card says how a renderer or browser behaves in practice.

An agent that did not write the cards audited ten random ones at `15d2f7b`. It found no wrong formula, but several cards needed corrections and several oracles were too weak. Both were fixed. The audited mutants and 32 more were then run against the new oracles. Three pass, and none is a wrong result: a mirrored snowflake, the older sRGB threshold of 0.03928, and a different spread of Poisson-disc candidates. This audit is not an approval.

Session 05, which owns the related benchmarks, then read all 32 cards at `6eaa5a3` and ran 47 altered examples. It approved none and asked for changes to eight: a triangulation that failed at small scales, a wrong remark about Gray–Scott units, and oracles that accepted wrong code. Those are fixed here and wait for its second look. It could not read the primary sources either.

## Sources and rights

- Most papers and specifications were confirmed from search listings only. Their text was **not** read, because their sites could not be reached. Each entry in [`sources.json`](sources.json) says how it was checked and what stays open.
- A DOI is given only where one was confirmed.
- `cite-only` means that facts are cited and no text, code or figure was copied. `licensed` names the licence in the package that was read.
- No artist's work is included.

## Review

A review names a card, its digest, the reviewer and a verdict. The digest covers the card, its sources and the code of all examples and oracles, so a change to any makes the review `outdated`. An author cannot review their own card, and one open dispute outweighs any approvals. Names are asserted and not proven.

To review a card, read it against its sources, run its tests, and add an entry to `reviews.json`. `library.digest(id)` gives the digest.

`revoke(sourceId)` withdraws every card that lists the source. It lasts for the life of the object. To make it permanent, remove the source and its cards.

## Not done

- Independent review, including the audit of ten random cards that #20 asks for.
- Reading the primary sources behind the cards marked `listing`.
- Linking the technique catalogue in the private research folder, which this session could not open.
- Rendering fixtures for p5, Canvas and SVG (#24), Three.js (#25), and WebGL and WebGPU (#26).

## Historical evidence boundary

The technique lab consumes `eligibleMethods` for current reviewed and tested methods with checked
non-historical documentation. The population remains empty until independent review is recorded.
`reviewInventory` reports per-family totals and review state, separating tested implementation
from historical influence. The history graph in `knowledge/art-history/` owns factual edges,
not the tested method cards. No card review was added by this branch.

The v3 review digest also binds declared browser requirements, their support records and their
source versions. An approval from the earlier digest needs another review. The strict technique
gate requires an explicit browser for WebGL and WebGPU, including `any`-target cards. Unavailable
support and conflicting applicable API documentation exclude candidates. The library lookup remains
available for documenting unsupported variants.

Use `pnpm test knowledge/creative apps/technique-lab` for the supported/unsupported lookups and
case audit. The authored examples and all existing pass and fail oracles remain attached.
Independent card approvals and primary-source review are still required to meet the 24-card target.

A withdrawal also retracts method cards whose review digest depends on the withdrawn browser
capability source. For example, withdrawing the browser compatibility snapshot retracts
Canvas density and WGSL layout cards while a standalone Koch turtle method stays available.
