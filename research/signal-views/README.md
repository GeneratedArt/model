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
