# Independent patch review

Issue [#18](https://github.com/GeneratedArt/model/issues/18). Use
`createReviewPacket` with host-resolved base, head, tree and patch digests,
the approved file scope, the evaluator-owned oracle and environment, and base,
candidate and rollback observations. An example in the feature builder requires
the same contract test to fail, pass and fail while the old client and
unrelated account checks pass all three times. A changed oracle, skipped
mandatory check or changed head blocks review.

Pass actual observations only from an independently controlled execution
channel. An in-process report from candidate code cannot supply independent
observations. The digest identifies a packet. The host must retrieve the
recorded packet and human decision from its trusted stores. The API never
promotes work. `reviewIsCurrent` refuses synthetic evidence and checks that
the independent human decision still applies to the current packet.

Run `pnpm test apps/review apps/feature-builder`. Remove the packet consumer to
roll back. The independent 40/50 cohort and qualified container or browser
execution remain outstanding.

When an independently reconstructed checkout is available, pass its base tree, candidate tree
and patch identity through `checkout`. A substituted tree or diff blocks the packet even when the
branch title and head revision still match.
