# Isolated creative toolchain profiles

Issue [#257](https://github.com/GeneratedArt/model/issues/257). The inventory
distinguishes registered Node and built-in browser fixture boundaries from
unregistered JVM Processing, Python/py5, Rust/wgpu, C++/openFrameworks, Naga,
Blender and Faust. An installed tool is only an inventory fact. This API
produces `NOT_RUN` outcomes. The runner and artwork sandbox own executable
allowlists, isolation probes and cleanup.

A qualification run must record validate/build where relevant, launch,
bounded capture, cleanup and replay. A profile registration must pin the
executable plus loaded libraries, fonts, locale, precision and applicable OS
and driver revisions. Its independently observed receipt needs CPU, memory
and process ceilings, wall time, file and frame limits, verified cleanup,
peak memory where available and artifact hashes. GPU claims require
enforced GPU isolation and physical adapter evidence.

Run `pnpm test bench/creative-toolchains packages/runner packages/artwork-sandbox`.
A browser claiming availability while its digest differs from its approval
remains `NOT_RUN`. Remove the inventory consumer to roll back. Node and
browser probes are documented in the boundary packages. Two qualified creative
environments and physical GPU evidence remain open.

Use `node bench/creative-toolchains/src/cli.ts` for current host inventory.
It reads a fixed set of installation paths and invokes the existing boundary
probes. Tools installed elsewhere and Python packages without a registered
profile remain unverified.
