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

An explicit library inventory can rule out a missing JVM or SDK even when the target appears in the
installed list. The emitted Processing and py5 profiles use P2D and require a native OpenGL-capable
device. Set `requiredGpuClass` for installations where software rendering is unacceptable, and
`artifactDigest` when a recommendation must apply to the exact measured build. A qualified
observed receipt supports runtime stages. A synthetic receipt supports catalogue development
through source generation. Timings and fidelity remain unknown outside the named workload.

Use `minimumEditability` and `minimumPortability` when the artist sets a firm minimum. A latency
or fidelity measurement is comparable only within its workload cohort. Multiple receipts for the
same exact profile and workload are ambiguous until the caller selects which receipt to present.
The authoring adapter in `bench/creative-portability/src/route.ts` narrows the catalogue to targets
that can provide files and provide the requested output. It binds execution claims to the digest
of the generated bundle.
