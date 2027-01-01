# Artistic input contract v1

Issue [#232](https://github.com/GeneratedArt/model/issues/232). The JSON envelope declares its version,
kind, source, channels, optional sample rate, optional spatial frame and kind-specific data. Readers
accept scalar or vector series, irregular events, category sequences, matrices, rasters, volumes,
paths, point clouds, graphs, numeric text features and abstract sequences. Category strings are
opaque labels. Graph node and edge identities survive input reordering.

Time uses integer microseconds. Observation and arrival timestamps remain distinct. Channels declare a
unit, measurement mode and calibration. Normalization converts values and scales uncertainty separately.
Missing, paused, censored and invalid observations carry no number. Estimated and stale observations
retain status and uncertainty. The Python validator bounds bytes, counts and dimensions, refuses unknown
fields and versions, and never interprets references or expressions. The v1 envelope is a Model fixture
interface. Product persistence and legacy manifest replay have separate contracts.

JSONL begins with the envelope header followed by one data record per line for list-shaped input.
CSV has the fixed columns `atUs,arrivedUs,status,value,uncertainty,unit` and supplied metadata. ASV1
is a little-endian fixture format with a magic value, count and time/value/uncertainty triples. See the
picker for authorization and static observation readers.

Run `python3 -B apps/art-inputs/test_studies.py`. The suite covers every kind, stable graph ordering,
unit equivalence, malformed metadata, duplicate keys, overflow, and separate missing and measured zero.
To roll back, retain the original input and decode it with its prior adapter revision.

Two local-only adapters normalize additional files into the existing envelope. `.table` is JSON with
`version: 1`, declared fixture `rights`, ordered `columns` entries with `name` and `unit`, and `rows`
containing `id`, `status`, and keyed `values` and `uncertainties`. Normalize each column independently.
Missing rows use null measurements. Row IDs establish stable local order and stay within the picker.

The `.geojson` profile accepts only Point entries in a FeatureCollection with a declared lon/lat
`reference`, measurement `unit` and fixture `rights`. Feature `properties` contain `status`, scalar
`value` and `uncertainty`. Longitude precedes latitude. The fixed local frame uses equirectangular
east/north offsets in metres, within 5 km per axis and away from the poles. A non-point geometry,
oversize region, remote member, unknown unit or duplicate ID is refused. This projection serves
editable artwork. Preserve the declared reference for replay and undo.
