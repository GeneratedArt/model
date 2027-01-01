# Atmosphere studies

Issue [#239](https://github.com/GeneratedArt/model/issues/239). Original clear-day and storm-front
profiles contain temperature, humidity, pressure, illumination, cloud cover, particulate concentration
and carbon dioxide. Companion wind profiles carry east/north motion and rain profiles are explicitly
accumulated. The wind-from convention is converted to the direction of motion. A calm direction is
undefined. A decreasing gauge resets rather than creating negative precipitation.

The spectral source controls are artistic fixture inputs. Masked light and stale readings stay visible
as distinct states. Time uses elapsed microseconds. Explicit offset handling is tested in the local
observation adapter. Restore the prior source and fixed mapping range for rollback.

Run `python3 -B research/biosignal-art/studio.py atmosphere storm-front /path/to/front --sound`
for a synthetic wind drawing and sound texture. Use `clear-day` for the quieter counterpart.
Pressure tendency affects the contour, light changes mark strength, east wind pans the texture,
and rain increments set the grain balance. `--lock-wind` locks the wind geometry and stereo
position. `--mute-rain` removes rain grain while retaining the other controls.

The reference uses elapsed time without local time-zone guessing. Air channels are illustrative
inputs, and the fixture does not establish humidity compensation or calibration validity.
Delayed illumination, stale calibration and saturation mask a slot. A falling cumulative
precipitation reading resets the gauge and contributes no grain at the reset. A north wrap does
not flip the wind motion. Restore the earlier style, station fixture and locks to undo.
