# Synthetic pulse and breathing studies

Issue [#238](https://github.com/GeneratedArt/model/issues/238). The analytic fixtures cover pulse
interval, breathing envelope, slow conductance and band power. Lost samples, invalid contact and
censored amplitude have distinct states. A coarse four-level breathing score reduces timing detail.
The tests show that more than one sample sequence produces the same score. This result carries no
anonymity, physiological or medical claim.

Use the picker’s `breathing` fixture for an editable portrait, a muted SVG or a bounded WAV cue.
The consent conformance suite invalidates a combined derivation when one modality is revoked. Undo
artist controls by restoring the earlier graph.

## Coarse portraits

```sh
python3 -B research/biosignal-art/studio.py portrait breathing /path/to/silent-breath
python3 -B research/biosignal-art/studio.py portrait ecg-shape /path/to/toy-pulse --sound
```

The samples are analytical or invented. ECG and EEG studies use toy wave shapes with censored,
lost-contact and marked drift intervals. Rate and adjacent interval variation are calculated from
artificial pulse intervals. They provide no interpretation of the signal owner. The fictional
genome-inspired track contains only ordinal marker classes for a graphic score. There are no
sequences, organism data, genes or experimental protocols.

A portrait uses four levels, a mask, and uniform independent presentation slots. The waveform
mode on the trusted local preview path can compare exact fixture event times with the coarse score.
Different fixture timings and levels can produce identical coarse exports. Exported geometry and
audio are still derivatives. An independent disclosure review remains required for human data.

Every study writes editable SVG, v1 `style.json` and a synthetic receipt. Review the saved style,
edit its palette, size, ink or slot length and pass it with `--style`. Sound requires `--sound`
and is synthesized into stereo PCM locally. Undo by restoring the earlier style and fixture.
A masked block is silent, including a saturated block. The test command is
`pnpm test research/biosignal-art bench/movement-studies bench/split-locality`.
