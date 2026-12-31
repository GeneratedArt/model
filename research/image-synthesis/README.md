# Local image synthesis research

Issue [#205](https://github.com/GeneratedArt/model/issues/205). Run `pnpm test research/image-synthesis` or
`PYTHONPATH=research/image-synthesis/src python3 -B research/image-synthesis/test/image_cases.py`.

`image_request` accepts a canonical, bounded v1 request for explicitly selected `direct-image`.
It binds an approved brief, a local prompt reference and output rights. Mask, edge and depth
controls carry same-sized grayscale bytes, a digest and their own rights reference. A recipe
pins the model, encoder, tokenizer, denoiser, decoder, library, sampler, steps, guidance, precision
and device. Requests carry memory, work storage and wall-time limits.

The 512 and 1024 square fixtures replay with the same per-frame digest for an unchanged seed.
The harness supplies the fixture scheduler, a synthetic worker and a local artifact directory.
Within a reservation, the port checks control bytes and output frame shape. It releases the
reservation and discards partial files after cancellation, corruption, capacity failure or refusal.
A code-only request returns `method_not_selected`; remote references and mismatched controls
are also rejected. The result uses an opaque digest-based file reference scoped to the local workspace.

The diffusion candidate is disabled by default. A future real dispatch needs a reviewed local worker,
an offline launch and artifact admission receipt, a #190 reservation and independently evaluated output.
Native worker v1 only has a text invocation. Media requests stay in the proposed research envelope
until the #175 and #183 owners qualify a typed media operation. The reference comparator reports
observed counts, seam error, local image error, blank output and editability separately. Independent
preference is a separate review. Disable the real-worker injection or restore the earlier versioned
request and manifest to roll back.

The opt-in `diffusion_worker` connects the research port to a prepared local text-to-image pipeline with the pinned recipe. The trusted host supplies the pipeline, a bounded prompt resolver, a seeded device generator and a peak-memory meter within its approved offline and resource boundary. The adapter has no loader. The baseline profile refuses image controls for this text-to-image pipeline before reservation. It validates RGB8 shape and exact frame count, checks cancellation between inference steps, and verifies captured frame digests before comparison.

Run `python3 -B bench/inference/media_evaluation.py` for the two image sizes paired with an editable procedural reference. These are original synthetic outputs. Similarity and subject-layout measurements describe this fixture. Independent preference remains unknown.
