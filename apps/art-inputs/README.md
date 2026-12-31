# Local artistic input picker

Issue [#250](https://github.com/GeneratedArt/model/issues/250). Run:

```sh
python3 -B apps/art-inputs/run.py --catalogue
python3 -B apps/art-inputs/run.py --domain biosignal --fixture breathing
python3 -B apps/art-inputs/run.py --domain earth --fixture spectral-sky --channel 1 --muted
```

Add `--output` with a new SVG path to save editable original marks, field cells, a gesture plate or
a network study. Add `--sound-output` with a new WAV path for a non-musical parameter cue and
`--time-scale NUM DEN` to disclose time compression. Derived cues use relative microseconds.
The score identifies when fixture list order, stable edge IDs or a raster scan supply synthetic
cue times. Clock uncertainty belongs to observations that declare an observation clock.
The catalog labels file and offline replay capability. Device and provider adapters stay unavailable.

To pick an authorized synthetic local file, give `--directory`, `--filename` and
`--approve-synthetic-file`. JSONL carries its header. The chosen built-in fixture supplies channel
and time metadata for CSV, little-endian ASV, length-prefixed fixture OSC and static SensorThings
observations. The observation reader requires explicit time offsets and refuses paging or remote
references. The offline OSC subset accepts one fixed two-float sample per timestamped bundle.
No file guessing, symlink following or network calls occur during selection.

The preview shows channel ordinals, units, calibration status, uncertainty and bounded derived
controls. Selection is memory-only. Save is explicit and purpose-bound. `Picker.stop()` pauses
replay and `Picker.forget()` revokes the grant and clears the active selection.

Run `python3 -B apps/art-inputs/test_studies.py`. To roll back, stop the picker and return to the
previous fixture adapter and graph.
