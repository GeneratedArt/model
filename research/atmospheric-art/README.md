# Atmosphere studies

Issue [#239](https://github.com/GeneratedArt/model/issues/239). Original clear-day and storm-front
profiles contain temperature, humidity, pressure, illumination, cloud cover, particulate concentration
and carbon dioxide. Companion wind profiles carry east/north motion and rain profiles are explicitly
accumulated. The wind-from convention is converted to the direction of motion. A calm direction is
undefined. A decreasing gauge resets rather than creating negative precipitation.

The spectral source controls are artistic fixture inputs. Masked light and stale readings stay visible
as distinct states. Time uses elapsed microseconds. Explicit offset handling is tested in the local
observation adapter. Restore the prior source and fixed mapping range for rollback.
