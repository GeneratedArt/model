# Earth and sky studies

Issue [#240](https://github.com/GeneratedArt/model/issues/240). The imaginary shelf combines a tide
profile, wave period, currents, salinity and turbidity with a positive-down depth raster. The canopy
field carries moisture, light and level summaries. A three-axis seismic fixture retains signed
displacement. The sky has explicit channel indices, a cloud mask and a separate brightness series.

The local raster and scan use a synthetic cell grid. Scan direction, cell pitch, time per cell and
channel are explicit. Missing cells remain absent in the SVG and parameter cue. Scientific CRS,
vertical datum calibration, measured field import and physical accuracy require their own metadata
and evidence. Restore the previous channel, mask and axis selection to roll back.

Try `python3 -B research/biosignal-art/studio.py terrain spectral-sky /path/to/field
--band middle-band --reverse --sound`. The point geometry remains fixed when the row scan reverses.
The declared band names and order, local grid pitch and fictional vertical datum belong to the
fixture. The scan records cell order and fixed slots. The cloud mask lives in both SVG and PCM.
Depth, canopy growth, tide, seismic and brightness have separate presets. Tide period maps to
pitch independently of tide displacement. Signed seismic values drive a ribbon and stereo
placement. The sound is a parameter mapping from fixture values. No microphone recording or
direct waveform playback is involved. Restore the previous band, traversal and style to undo.
