# Gesture studies

Issue [#241](https://github.com/GeneratedArt/model/issues/241). Original analytic gesture,
acceleration, orientation, depth points and a pressure variation support a static plate and
time-aligned cues. The gesture is a known trajectory. Acceleration includes a nominal gravity term.
Quaternion rotation accepts the sign-equivalent representation. Separate curve segments keep lost
tracking from drawing an artificial join. Equal-distance sampling is based on explicit positions
and speed scales with the declared time factor.

Calibration against a physical device and a 4D geometry integration remain separate. Restore the
earlier trajectory, time factor and viewpoint to roll back.
