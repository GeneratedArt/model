# Six dimensional studies

Issue #230. Each original synthetic study exports a contact-frame SVG, 24
CPU-rendered grayscale frames and a reproducible receipt. The studies are a
tesseract section, quaternion terrain, projected Hopf fibres, fivefold
quasicrystal-inspired mosaic, interference walk and standing-wave ink field.

The walk and ink field also produce original, quiet test bursts as mono PCM.
The clock is 12 fps and 24,000 Hz. Every 2,000-sample marker is verified from
the PCM bytes against its frame. These fixture tests do not access devices.
Use the SVG as a reduced-motion alternative. Change the motion multiplier
from 1 to 2 with the same seed. Restoring 1 reconstructs the original receipt.
A frozen frame set or slipped waveform fails.

Run `pnpm test labs/dimensional-studies`. Restore the original seed and
motion multiplier to reverse an edit. Approved model comparisons remain open.

Call `contactSheet(seed)` to export the six vector previews in a single
labeled SVG.
