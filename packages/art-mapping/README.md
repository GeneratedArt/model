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
