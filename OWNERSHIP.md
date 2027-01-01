# Ownership

One issue owns each path. The issue's assignee is the only writer. Paths come from the issue specifications.

| Path                                                              | Issue                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------ |
| Root files, `scripts/`, `.github/`, `docs/`, `packages/contracts` | [#2](https://github.com/GeneratedArt/model/issues/2)   |
| `packages/evidence-store`                                         | [#2](https://github.com/GeneratedArt/model/issues/2)   |
| `research/inventory`                                              | [#3](https://github.com/GeneratedArt/model/issues/3)   |
| `security/policy`                                                 | [#4](https://github.com/GeneratedArt/model/issues/4)   |
| `research/product-map`                                            | [#5](https://github.com/GeneratedArt/model/issues/5)   |
| `evaluation/protocol`                                             | [#6](https://github.com/GeneratedArt/model/issues/6)   |
| `governance/rights`                                               | [#7](https://github.com/GeneratedArt/model/issues/7)   |
| `packages/ingest-drive`                                           | [#8](https://github.com/GeneratedArt/model/issues/8)   |
| `packages/repo-graph`                                             | [#9](https://github.com/GeneratedArt/model/issues/9)   |
| `packages/ci-receipts`                                            | [#10](https://github.com/GeneratedArt/model/issues/10) |
| `packages/gateway`                                                | [#11](https://github.com/GeneratedArt/model/issues/11) |
| `bench/inference`                                                 | [#12](https://github.com/GeneratedArt/model/issues/12) |
| `packages/memory`                                                 | [#13](https://github.com/GeneratedArt/model/issues/13) |
| `apps/ask`                                                        | [#14](https://github.com/GeneratedArt/model/issues/14) |
| `packages/telemetry`                                              | [#15](https://github.com/GeneratedArt/model/issues/15) |
| `packages/orchestrator`                                           | [#16](https://github.com/GeneratedArt/model/issues/16) |
| `packages/runner`                                                 | [#17](https://github.com/GeneratedArt/model/issues/17) |
| `apps/review`                                                     | [#18](https://github.com/GeneratedArt/model/issues/18) |
| `labs/evidence-sync`                                              | [#19](https://github.com/GeneratedArt/model/issues/19) |
| `knowledge/creative`                                              | [#20](https://github.com/GeneratedArt/model/issues/20) |
| `packages/artwork-manifest`                                       | [#21](https://github.com/GeneratedArt/model/issues/21) |
| `packages/artwork-sandbox`                                        | [#23](https://github.com/GeneratedArt/model/issues/23) |
| `bench/algorithms`                                                | [#22](https://github.com/GeneratedArt/model/issues/22) |
| `bench/browser`                                                   | [#24](https://github.com/GeneratedArt/model/issues/24) |
| `bench/p5`                                                        | [#24](https://github.com/GeneratedArt/model/issues/24) |
| `bench/three`                                                     | [#25](https://github.com/GeneratedArt/model/issues/25) |
| `bench/shaders`                                                   | [#26](https://github.com/GeneratedArt/model/issues/26) |
| `packages/render-jobs`                                            | [#30](https://github.com/GeneratedArt/model/issues/30) |
| `bench/operations`                                                | [#34](https://github.com/GeneratedArt/model/issues/34) |
| `packages/github-release`                                         | [#28](https://github.com/GeneratedArt/model/issues/28) |
| `packages/ipfs-provenance`                                        | [#29](https://github.com/GeneratedArt/model/issues/29) |
| `bench/contracts`                                                 | [#31](https://github.com/GeneratedArt/model/issues/31) |
| `bench/indexer`                                                   | [#32](https://github.com/GeneratedArt/model/issues/32) |
| `bench/marketplace`                                               | [#33](https://github.com/GeneratedArt/model/issues/33) |

Issues not listed here choose a new directory under an existing top-level group, add a row, and request review from the #2 owner. Directories under `packages/`, `apps/`, `adapters/`, `labs/`, `bench/`, `security/`, `governance/`, `evaluation/`, `research/` and `knowledge/` that contain a `package.json` join the workspace automatically.

## Mathematical art

| Path                       | Issue                                                    |
| -------------------------- | -------------------------------------------------------- |
| `bench/fractal-space`      | [#222](https://github.com/GeneratedArt/model/issues/222) |
| `bench/attractor-drawing`  | [#223](https://github.com/GeneratedArt/model/issues/223) |
| `bench/nonperiodic-design` | [#225](https://github.com/GeneratedArt/model/issues/225) |
| `bench/living-patterns`    | [#227](https://github.com/GeneratedArt/model/issues/227) |

## Cloudflare connector

A path below stands for `packages/cloudflare/src/<path>` and `packages/cloudflare/test/<path>`. #66 integrates the shared files of the package together with the #2 owner.

| Path                                                                    | Issue                                                    |
| ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `packages/cloudflare` (shared files), `core/contracts`, `core/fixtures` | [#66](https://github.com/GeneratedArt/model/issues/66)   |
| `change/high-impact`                                                    | [#94](https://github.com/GeneratedArt/model/issues/94)   |
| `change/iac`                                                            | [#106](https://github.com/GeneratedArt/model/issues/106) |
| `change/network`                                                        | [#89](https://github.com/GeneratedArt/model/issues/89)   |
| `change/planner`                                                        | [#83](https://github.com/GeneratedArt/model/issues/83)   |
| `change/storage`                                                        | [#90](https://github.com/GeneratedArt/model/issues/90)   |
| `change/workers`                                                        | [#88](https://github.com/GeneratedArt/model/issues/88)   |
| `core/operations`                                                       | [#73](https://github.com/GeneratedArt/model/issues/73)   |
| `core/transport`                                                        | [#76](https://github.com/GeneratedArt/model/issues/76)   |
| `findings/engine`                                                       | [#84](https://github.com/GeneratedArt/model/issues/84)   |
| `findings/remediation`                                                  | [#93](https://github.com/GeneratedArt/model/issues/93)   |
| `findings/rules`                                                        | [#91](https://github.com/GeneratedArt/model/issues/91)   |
| `guide/reference`                                                       | [#102](https://github.com/GeneratedArt/model/issues/102) |
| `guide/runbooks`                                                        | [#96](https://github.com/GeneratedArt/model/issues/96)   |
| `identity/audit`                                                        | [#75](https://github.com/GeneratedArt/model/issues/75)   |
| `identity/broker`                                                       | [#72](https://github.com/GeneratedArt/model/issues/72)   |
| `identity/grants`                                                       | [#67](https://github.com/GeneratedArt/model/issues/67)   |
| `identity/policy`                                                       | [#74](https://github.com/GeneratedArt/model/issues/74)   |
| `inventory/accounts`                                                    | [#77](https://github.com/GeneratedArt/model/issues/77)   |
| `inventory/advanced`                                                    | [#80](https://github.com/GeneratedArt/model/issues/80)   |
| `inventory/graph`                                                       | [#68](https://github.com/GeneratedArt/model/issues/68)   |
| `inventory/network`                                                     | [#81](https://github.com/GeneratedArt/model/issues/81)   |
| `inventory/reconcile`                                                   | [#82](https://github.com/GeneratedArt/model/issues/82)   |
| `inventory/storage`                                                     | [#79](https://github.com/GeneratedArt/model/issues/79)   |
| `inventory/workers`                                                     | [#78](https://github.com/GeneratedArt/model/issues/78)   |
| `mcp/clients`                                                           | [#100](https://github.com/GeneratedArt/model/issues/100) |
| `mcp/registry`                                                          | [#69](https://github.com/GeneratedArt/model/issues/69)   |
| `mcp/remote`                                                            | [#98](https://github.com/GeneratedArt/model/issues/98)   |
| `mcp/server`                                                            | [#95](https://github.com/GeneratedArt/model/issues/95)   |
| `qualification/bench`                                                   | [#101](https://github.com/GeneratedArt/model/issues/101) |
| `qualification/certification`                                           | [#105](https://github.com/GeneratedArt/model/issues/105) |
| `qualification/contracts`                                               | [#97](https://github.com/GeneratedArt/model/issues/97)   |
| `qualification/mock`                                                    | [#71](https://github.com/GeneratedArt/model/issues/71)   |
| `qualification/recovery`                                                | [#99](https://github.com/GeneratedArt/model/issues/99)   |
| `signals/contracts`                                                     | [#70](https://github.com/GeneratedArt/model/issues/70)   |
| `signals/incidents`                                                     | [#92](https://github.com/GeneratedArt/model/issues/92)   |
| `signals/logs`                                                          | [#85](https://github.com/GeneratedArt/model/issues/85)   |
| `signals/metrics`                                                       | [#86](https://github.com/GeneratedArt/model/issues/86)   |
| `signals/usage`                                                         | [#87](https://github.com/GeneratedArt/model/issues/87)   |
| `supervision/autonomy`                                                  | [#104](https://github.com/GeneratedArt/model/issues/104) |
| `supervision/workflow`                                                  | [#103](https://github.com/GeneratedArt/model/issues/103) |
