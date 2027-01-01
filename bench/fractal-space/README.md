# Editable fractal worlds

[#222](https://github.com/GeneratedArt/model/issues/222) provides bounded complex and quaternion studies. Render the original studies and edit their version 1 recipe using the [shared replay command](../algorithms/README.md#mathematical-art-studies).

- **Tidal Orbits** stores per-pixel integer escape counts, smooth estimates, derivative distance and minimum distance to an editable circular orbit trap. Zoom, trap position, relief and palette have independent controls. Pixel centers belong to the full frame, including when a tile is requested. The coordinate precision guard refuses a zoom once adjacent double-precision centers collapse. Pass `--orbit-cache /path/to/tidal-orbits.field.json` to reuse the numerical field for a palette or relief edit. A different zoom or trap requires fresh sampling.
- **Fourth Coordinate** renders four phases through a scalar-first quaternion Julia field. The first three axes map display and ray coordinates into quaternion space. The fourth sets slice offset. The preview uses a bounded ray sample count and a separate relief control. A candidate is a point whose orbit remained within the radius for the declared iterations. Thin features may fall between samples. A zero derivative produces an unavailable distance estimate. No finite cap proves an interior point or a true surface hit.

The independent test compares strict escape at the real boundary, conjugate samples, a complex subspace, edge continuity at tile boundaries, invalid inputs, and 16 coarse versus densely sampled rays. An early escape at the equality boundary or a fabricated hit at an exhausted ray budget fails.

## Native CPU comparison

The optional Rust kernel measures the orthographic, axis-aligned quadratic ray workload. Its output is a little-endian `u16` index per pixel, with `65535` for no candidate within the sampling budget. Rotated axes and rich per-orbit records use the Python reference. The native workload cap is enforced before writing any output.

```bash
rustc --edition 2021 -O -D warnings bench/fractal-space/native/orthographic.rs -o /tmp/orthographic
python3 -B bench/algorithms/reference/compare_ray_kernels.py /tmp/orthographic /tmp/orthographic-evidence.json
```

See the [progress record](../algorithms/math-art-progress.md) for measured CPU parity and runtime. GPU execution and higher-precision adaptive zoom are open capabilities. Revert the linked study change to roll back. Offline output can be discarded separately without changing source.

Mathematical reference for 3D deterministic fractals. [Hart, Sandin and Kauffman](https://www.evl.uic.edu/documents/raytracing3d.pdf)
