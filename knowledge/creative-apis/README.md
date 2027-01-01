# Creative API references

Issue [#255](https://github.com/GeneratedArt/model/issues/255). Run `pnpm test knowledge/creative-apis`.
Pass a qualified profile and version to `retrieveApis` for one exact symbol or to `retrieveTaskApis`
for a listed task. For Processing 4.4.10, a reviewed `frame-and-sample-clock` query returns the
`frameCount` card, its cited source locator and an original conversion to a zero-based clock.
Each candidate card needs a current review bound to the card digest and source revision.
Withdrawn cards, different versions and unresolved overloads are withheld.

`indexFixture` indexes up to 65,536 characters of controlled original source. Macros, dynamic calls,
unclosed strings and incomplete shader blocks produce partial results. The binding adapter associates
an explicit host slot and source line with a shader declaration in a complete fixture index. It
provides source navigation for review. Grammar coverage and independent source review are tracked
separately. Roll back by restoring the prior catalogue and review receipts.

`retrieveFixtureApis` attaches reviewed API cards to lexical calls in a frozen fixture.
For example, the Processing Java call `ellipse(16, 20, 4, 7)` can cite its original line and
the exact reviewed Processing card. A changed fixture digest, unclosed call, inconsistent shader
marker or incompatible dialect withholds that citation. Duplicate WGSL group and binding slots
withhold host links. Review applies to each exact card and revision. The index never grants
execution authority. The Blender 4.3 Geometry Nodes card documents interface sockets separately
from mesh authoring.
