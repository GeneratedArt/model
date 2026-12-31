# Earth and sky studies

Issue [#240](https://github.com/GeneratedArt/model/issues/240). The imaginary shelf combines a tide
profile, wave period, currents, salinity and turbidity with a positive-down depth raster. The canopy
field carries moisture, light and level summaries. A three-axis seismic fixture retains signed
displacement. The sky has explicit channel indices, a cloud mask and a separate brightness series.

The local raster and scan use a synthetic cell grid. Scan direction, cell pitch, time per cell and
channel are explicit. Missing cells remain absent in the SVG and parameter cue. Scientific CRS,
vertical datum calibration, measured field import and physical accuracy require their own metadata
and evidence. Restore the previous channel, mask and axis selection to roll back.
