# Local image synthesis research

Issue [#205](https://github.com/GeneratedArt/model/issues/205). Run `pnpm test research/image-synthesis` or
`PYTHONPATH=research/image-synthesis/src python3 -B research/image-synthesis/test/image_cases.py`.

`image_request` accepts canonical, bounded v1 and v2 requests for explicitly selected `direct-image`.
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

The opt-in `diffusion_worker` connects the research port to a prepared local pipeline with the
pinned recipe. The trusted host supplies the pipeline, a bounded prompt resolver, a seeded device
generator and a peak-memory meter within its approved offline and resource boundary. The adapter
has no loader. The default `none` profile accepts v1 text-to-image. V2 adds these exact schemas:

| Profile | `source`                | `control`              | Settings forwarded                |
| ------- | ----------------------- | ---------------------- | --------------------------------- |
| `image` | Cleared RGB8 descriptor | `null`                 | Image and pinned `strength_milli` |
| `mask`  | Cleared RGB8 descriptor | Binary Gray8 mask      | Image, mask and strength          |
| `edge`  | `null`                  | Gray8 edge descriptor  | Guide image from a local decoder  |
| `depth` | `null`                  | Gray8 depth descriptor | Guide image from a local decoder  |

Set `strength_milli` to `null` for guide-only requests. The edge and depth recipes additionally
pin a separate `conditioner` artifact. The host can bind reviewed Diffusers text-to-image, img2img,
inpaint and ControlNet calling conventions to these profiles. Each exact instance requires local
safetensors, approved component and library digests, and a supervised offline boundary with
independently enforced timeout and device memory. Review the licence for inference, conditioning
and output separately. External preparation must use already-approved local artifacts and a
local-only loader with remote code disabled.

The authorization port must match every requested input role, content digest and rights receipt.
For a `mask` job, 255 marks the area the artist permits the engine to regenerate. The run restores
every original RGB byte where the mask is 0, even when the prepared engine changes the whole
picture. The result binds the approved brief, prompt, outputs, seed and input rights alongside the
component pins. The tests refuse missing grants, mismatched profiles and altered input bytes
before dispatch. Disable the prepared-worker injection to return to the original fixture path.
The Python tests that exercise prepared-engine calling conventions use stubs and provide contract
evidence. Compatibility, hardware behavior and actual image quality require local runs.

Run `python3 -B bench/inference/media_evaluation.py` for the two image sizes paired with an editable procedural reference. These are original synthetic outputs. Similarity and subject-layout measurements describe this fixture. Independent preference remains unknown.
