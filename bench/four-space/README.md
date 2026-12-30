# Four-space sculpture

Issue [#217](https://github.com/GeneratedArt/model/issues/217). Run `pnpm test bench/four-space`.
The centred unit tesseract has 16 vertices, 32 edges, 24 faces and eight cubic cells. The central W plane
yields an eight-vertex cube. The exterior plane at W = 0.6 yields an empty section. A coincident cell
is reported separately. Both the TypeScript implementation and independent Python fixture check incidence
and axis-aligned sections.

Rotation lists apply in the written order. Sections use a unit normal in four-space. Perspective edges
clip at the W near plane before division, then use a separate orthographic 3D viewing camera for the SVG
proof. The slice atlas supports a reduced-motion mode and exposes section source IDs. Topology changes need
per-frame meshes if exported to a fixed-topology target.

`native/section.rs` contains the bounded Rust point-intersection kernel. With a qualified local Rust
toolchain, build it using `rustc --edition 2021 --test bench/four-space/native/section.rs -o <scratch>/section-test`
and run the resulting fixture test binary. Source, compiled kernel and rendered proof have separate
evidence. Restore the earlier angle tracks, plane and recipe digest to replay or roll back.
