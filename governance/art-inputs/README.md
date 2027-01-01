# Media input rights conformance

Issue [#237](https://github.com/GeneratedArt/model/issues/237). `conformance` composes the rights
graph and revocation journal at a requested use. Citation, image study, transformation, display,
sound, storage, training, publication, print and commercial publication have separate purposes.
Scope inputs by exact item revision, media type, processing state, sensitivity, participants and
applicable contextual review. Treat inferred attributes as sensitive when they describe a person.

A metadata record with a citation grant can be cited. Displaying the artwork requires a separate
decision. A withdrawn or withheld source returns a redacted reason. An original neutral primitive
can replace the source when requested. A contextual decision applies to a particular use and
revision and carries two distinct reviewers. Cultural and legal determinations belong to
qualified reviewers. Distributed editions require a separate evaluation.

The authored suite covers more than 20 synthetic cases and probes restricted test markers across
filenames, logs, retrieval, previews, normalized values, time patterns, seeds and sound stems.
These probes cover the supplied markers and transformations. Real publisher and participant
credentials, cultural review and downstream removal require independent evidence.

```sh
pnpm test governance/art-inputs governance/revocation-replay
```

Rollback changes the fixture or adapter version and reapplies the current authority before
serving an earlier snapshot.

A context receipt must bind the input subject, revision, review category, purposes and
expiry. Supply a trusted digest verifier to `conformance`. Caller-provided reviewer names
alone carry no authority. The adapter checks the receipt at dispatch and again before
returning. It also requires an exact source digest on the rights graph, including for
evaluation and metadata.
