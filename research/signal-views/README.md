# Signal analysis views

Issue [#243](https://github.com/GeneratedArt/model/issues/243). The standard-library implementation
includes radix-2 FFT, STFT, bounded real wavelet coefficients, window coverage and peak envelope,
autocorrelation and a recurrence matrix. The STFT declares its taper, stride, frame center and bin
width in hertz. The real wavelet exposes the valid region and its pseudo-frequency. Unsupported
boundaries and missing windows remain explicit. Nonuniform data requires a stated resampling step.

Numerical fixtures cover an independent DFT bin, sine, DC, silence, impulse, gaps and the
window-length tradeoff. Use overlapping chunks that retain whole analysis windows when a request exceeds
the work limit. A waveform playback path and independent physical measurement validation remain
separate. Roll back by restoring the analysis version, sample rate and window.

`interpolate_regular` places irregular samples on a denser integer clock. Exact observations and
gaps remain explicit. Estimated samples carry their input index pair and interpolated error bound.
Circular interpolation can report an ambiguous direction. Downsampling requires a separate
anti-aliasing stage. `stft_batches` preserves global stride and overlapping windows while bounding
result batches and total computation.

Try `python3 -B apps/art-inputs/run.py --domain signal --fixture chirp-gap --spectrum
--spectral-ceiling 0.3 --spectral-octaves 4 --output /path/to/field.svg --sound-output /path/to/cues.wav`.
At 256 Hz, the 64-sample, 16-stride study yields 13 spectral windows, with four masked by the
explicit gap. Fixed display gain localizes edits to overlapping windows. With automatic gain, a
changed peak can affect the whole view. The optional octave shift maps measured bins to original
damped cues and timestamps them at window availability. Use `--recurrence 0.15` for the
paired-sample radial drawing. Restore the earlier ceiling, window settings and source to replay.

The picker also exposes `short-spectrum` and `long-spectrum` fixtures from the original chirp.
Their adapters use 16- and 64-observation windows respectively. Peak frequency and a fixed-scale
strength estimate cross into the mapping path. The observation timestamp is the window centre.
Availability is the later of the final supporting observation and the last supporting arrival.
Missing, stale or invalid input masks the window. No interpolation creates a fabricated peak.
