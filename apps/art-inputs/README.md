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

Use the same explicit approval to load `.table` and `.geojson` fixtures. The report lists counts of
measured and missing states along with the source units and clock or presentation basis. Table
columns and point ordering are described in the [input contract](../../native/contracts/art-inputs/README.md).
Use `--bind resonance=1` to assign a different zero-based channel to sound. The legend reports its
one-based channel ordinal. `Picker.preview(..., bindings=...)` accepts one channel ordinal or an
explicit category codebook per control. The local programmatic replay API takes a graph in
`start_replay`, then returns bounded chunks of derived controls via `replay_next(count, now_us)`.
Every chunk checks active authorization. Stop discards the cursor, and forget revokes the grant.

The synthetic `signal/chirp-gap` fixture can render a time-frequency SVG with `--spectrum` and a
fixed scale with `--spectral-ceiling 0.3`. With `--sound-output` and `--spectral-octaves 4`, the
sound cues use the strongest observed positive-frequency bin after window mean removal, four octaves higher. Cues are
available at the end of their analysis window. The receipt contains each window's start, center
and availability, frequency resolution and mapped frequency. `--recurrence 0.15` draws a separate
radial view of the same samples. Missing windows remain visible and generate no new sound cue.
