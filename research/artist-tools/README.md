# Creative diagnosis study

Owned by [#35](https://github.com/GeneratedArt/model/issues/35). A controlled comparison of three ways to diagnose a problem in an artwork: by hand, with an assistant that sees the code, and with an assistant that sees the code and the rendered frames.

**The study has not started.** There are no participants, no reviewers and no model runs, so human testing is pending and there is no result.

```bash
node research/artist-tools/src/cli.ts status
node research/artist-tools/src/cli.ts tasks
node research/artist-tools/src/cli.ts view at-01 code_and_image /tmp/at-01
```

## Tasks

[`tasks/tasks.v1.json`](tasks/tasks.v1.json) holds 24 synthetic tasks: rendering, shaders, missing assets, colour, timing, documentation and handoff. Each has an artist's brief, a short source, reserved lines and render times. Some have a defect. Some are exactly as the artist intended, and some cannot be answered without asking the artist.

Expected answers are private. The file holds a salted commitment to each one, and the programme owner keeps the key. The task's `kind` is public for coverage but is not shown to participants, because it hints at the answer. Anyone who has read the key, or the code that made it, cannot take part.

## Plan

[`src/preregistration.ts`](src/preregistration.ts) is fixed, and the task set pins its digest.

- Each participant sees a task once. Three participants cover all tasks in all arms, and a second group of three repeats the study.
- Every arm has the same time limit and one attempt.
- Two blinded reviewers decide acceptance. A wrong conclusion, an unsupported claim or a change to a reserved line cannot be accepted. An artist's veto stands. Nobody who took part judges anyone's work.
- Accepted results, unsupported claims, localization, disagreement, vetoes, review time and cost per accepted result are reported apart. There is no combined score.

The mechanical check compares renders, so any correct fix passes. `renderTrusted` runs only this repository's own sources. A participant's source must be rendered in an isolated runner, or its fix stays `not_rendered`.

## Recommendation

None yet. For internal use only, the next step is to approve a panel and a runner.

Nothing here is offered to artists. Each idea in [`src/concepts.ts`](src/concepts.ts) needs its own proposal and its own owner decision with an end date, whatever the study finds. These questions stay open for each one:

| Area          | Question                                                                   |
| ------------- | -------------------------------------------------------------------------- |
| Commercial    | Who pays, and does the cost per accepted result allow it?                  |
| Privacy       | Which unpublished work would leave the artist's control, and for how long? |
| Accessibility | Can people who cannot see the frames use it equally well?                  |
| Consent       | How does an artist opt in, refuse a suggestion, and withdraw work?         |

## Limits

- One person wrote the tasks and the answers. A second person still has to check the key.
- The programs are tiny. They say little about large works, real GPUs or WebGL.
- With 24 tasks only a large difference between arms can be detected.
- The related Drive documents could not be opened from this environment.
