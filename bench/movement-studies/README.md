# Gesture studies

Issue [#241](https://github.com/GeneratedArt/model/issues/241). Original analytic gesture,
acceleration, orientation, depth points and a pressure variation support a static plate and
time-aligned cues. The gesture is a known trajectory. Acceleration includes a nominal gravity term.
Quaternion rotation accepts the sign-equivalent representation. Separate curve segments keep lost
tracking from drawing an artificial join. Equal-distance sampling is based on explicit positions
and speed scales with the declared time factor.

Calibration against a physical device and a 4D geometry integration remain separate. Restore the
earlier trajectory, time factor and viewpoint to roll back.

Try `python3 -B research/biosignal-art/studio.py movement pressure-ribbon /path/to/ribbon --sound`.
The original gesture also supports a chronoplate, depth silhouette and damped mobile. Orientation,
angular velocity, force, acceleration, proximity and depth profiles are synthetic. Pressure aligns
by the declared normalized duration, with lost tracking represented by an empty slot. The frame
lookup evaluates timestamps independently of display FPS. `--view mirror` changes the picture
view and `--reduced-motion` fixes the mobile pose. Timing and visual edits stay separate from the
fixture. Sound attacks follow turning points and the source x-coordinate maps to stereo balance.

The separate `actuatorSection(control)` TypeScript adapter feeds a bounded synthetic pressure
value into the existing four-dimensional section implementation. This changes slice geometry
independently of the viewer, in contrast with camera motion around a fixed three-dimensional object.
Restore the source fixture, saved style and selected view to undo.
