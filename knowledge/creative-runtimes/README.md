# Creative target selection

Issue [#254](https://github.com/GeneratedArt/model/issues/254). Run `pnpm test knowledge/creative-runtimes`.
The version 1 catalogue records host, framework version, library requirements, device, memory headroom,
outputs and licence metadata. Supply a frozen host snapshot with installed and licensed targets, then
request the desired output, effects and minimum evidence stage. A browser-only SVG plot needs the
`typed-svg` profile when a CPU, 128 MiB of headroom and the profile are available.

Selection returns a fingerprint, the chosen profile, up to three alternatives and rejected profiles
with reason codes. GPU observations distinguish hardware and software. Latency and fidelity apply to
the named workload and evidence class. An absent licence, unavailable runtime, unknown memory or
incompatible device yields a rejection. A built or later stage needs an explicit qualified profile.
Catalogue entries describe candidate support pending independent version and licence review.

Pin the catalogue version and snapshot fingerprint when recording a selection. Restore the earlier
catalogue and host snapshot to reproduce an earlier decision.
