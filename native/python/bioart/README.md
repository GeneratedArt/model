# Synthetic activity admission

Issue [#189](https://github.com/GeneratedArt/model/issues/189). The local reference keeps grants in
memory and binds them to account, artwork, source, version, expiry and purpose. Revocation invalidates
dependent mixes. Other permitted sources remain usable. Public status contains bounded states and
the synthetic orderability flag. The local adapter handles only original fixture inputs.

The candidate split contract preserves measured rest, a distinct unavailable interval and source
coverage. Leading and multiple gaps return an unresolved verdict. Fixed speed normalization produces
equivalent controls for equivalent units and avoids whole-series rescaling.
The production window, consent and immutable edition contracts are pinned by the issue. This branch
delivers synthetic conformance and leaves product engine parity, provider integration and persistence open.

Run `python3 -B apps/art-inputs/test_studies.py`. Cross-account, revoked, expired and unsupported
purposes fail before preview export. Stop a local session and forget the selection to discard its grant.

## Release boundary

The synthetic admission path binds derived lineage to the session instance as well as artwork,
active grant version and purpose. An optional half-open window limits the original observations
available to the local feature extractor. Whole-source consumers such as the general picker
refuse a window-limited grant. The session holds a weak source reference. Revoking a
modality invalidates mixtures, while grants for other modalities remain available. Source rights
are checked alongside each save or share request. Re-admission requires a newer consent version.

The portrait profile computes four-level blocks for a fixed artist presentation clock. It retains
gaps and masks values outside declared limits. Its release receipt exposes the profile version,
synthetic classification, mask count and presentation basis. It omits sample values, source
identifiers, source timestamps, private hashes and grant metadata. Exact timing is available only
to the trusted local preview helper. A many-to-one transformation reduces detail, with no anonymity
qualification. A file already saved under authorization can survive withdrawal outside this process.

## Pinned product comparison

| Interface                | Pinned product evidence                                                                                                                                                                                                                                                                                                                                              | Model-side synthetic boundary                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Make and provider        | [Connect Make](https://github.com/GeneratedArt/platform/blob/819ea7d32d8c348918a0fd5e48d6732ace15d43f/docs/contracts/connect-make.md) and [provider adapter](https://github.com/GeneratedArt/platform/blob/819ea7d32d8c348918a0fd5e48d6732ace15d43f/docs/contracts/connect-provider-adapter.md) specify browser window import and separately scoped provider access. | Caller-supplied synthetic fixtures. Live connection, OAuth, and provider coverage are unavailable.    |
| Identity and permission  | [Consumer consent](https://github.com/GeneratedArt/platform/blob/819ea7d32d8c348918a0fd5e48d6732ace15d43f/docs/contracts/consumer-identity-consent.md) distinguishes make, keep and downstream purposes, versioning and withdrawal.                                                                                                                                  | Session-bound preview, derive, save, share and revocation. Synthetic output has `orderable: false`.   |
| Placement                | [Native companion decision](https://github.com/GeneratedArt/platform/blob/819ea7d32d8c348918a0fd5e48d6732ace15d43f/docs/release/decisions/native-companion.md) records the web choice.                                                                                                                                                                               | An offline Python reference with no service or device connection.                                     |
| Window and normalization | [Window recipe](https://github.com/GeneratedArt/platform/blob/bf35b1cf53a734911f3187a6ccd0306240cf657c/workers/api/client/make/window-recipe.ts) calculates a chosen slice and its coverage summary.                                                                                                                                                                 | Local half-open watch scope plus a coarse experimental portrait. No final storage format is inferred. |
| Render identity          | [Engine v1](https://github.com/GeneratedArt/platform/blob/819ea7d32d8c348918a0fd5e48d6732ace15d43f/workers/api/client/engine/v1/index.ts) derives a seed from canonical recipe and style.                                                                                                                                                                            | Stable local slot seeds and synthetic replay. Product seed and render parity remain unmeasured.       |

Run `pnpm test research/biosignal-art bench/movement-studies bench/split-locality` for focused
offline checks. Restore a reviewed prior presentation recipe and grant a fresh scoped consent
to replay an earlier authorized edition.
