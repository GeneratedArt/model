# Editable data-to-art mappings

Issue [#234](https://github.com/GeneratedArt/model/issues/234). Version 1 graphs declare ordered
closed operations per control. Bind a normalized feature, apply calibration, fixed normalization,
bounded trailing averaging, threshold, interpolation, response curve or rational time remapping, and
route it with a fixed limit. Geometry, colour, composition, motion, density, material and sound are
supported target labels. Each cue carries the sample indices it depends on and uncertainty where
available. Missing measurements stay absent. A bounded interpolation step applies only to explicitly
eligible estimates. Locked controls have an empty source influence.

The legend carries the association, rationale, units, range and controls. The local preview offers
solo, muted and static views. Keep the prior immutable graph for undo and compare the affected
control/time spans with `change_spans`. Use a fixed range for edit-local artwork. Shader, audio and
publisher consumers can retain their own execution paths. Restore the earlier graph and its input
recipe to roll back.

Each control can bind to its own normalized input channel, or to an explicit numerical codebook for
categorical input. Channel ordinals and units appear on the legend. Category names stay within the
picker. Texture and dimensional controls use the same fixed bounds. Zero remains a measurement.
Irregular interpolation records both source indices, retains explicit gaps and propagates the
declared endpoint error bounds for scalar signals. Ordinal SVG marks and local-map cells identify
their corresponding cue with `data-cue-index`. The control's influence indices connect the exported
shape or cue to normalized observations. Fixed ranges are required for an edit-local display.
