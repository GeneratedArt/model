import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { SPECIALIST_CASES, FACTUAL_CASES } from "../src/cases.ts";
import { developmentCase, evaluateDevelopment } from "../src/index.ts";
import { context, fixtureAnswer } from "./support.ts";

test("48 public matched examples and factual fixtures preserve separate denominators", () => {
  const cases = [...SPECIALIST_CASES, ...FACTUAL_CASES];
  const driver = new Map(cases.map((item) => [item.id, [fixtureAnswer(item)]]));
  const run = evaluateDevelopment(cases, driver, context);
  assert.equal(run.firstAttempt, 50);
  assert.equal(run.accepted, 50);
  assert.equal(run.evidenceClass, "synthetic");
  assert.equal(run.costPerAcceptedMicros, null);
  const known = evaluateDevelopment(
    cases,
    new Map(cases.map((item) => [item.id, [{ ...fixtureAnswer(item), costMicros: 4 }]])),
    context,
  );
  assert.equal(known.costPerAcceptedMicros, 4);
  const constant = evaluateDevelopment(
    cases,
    new Map(
      cases.map((item) => [
        item.id,
        [{ ...fixtureAnswer(item), state: "answered" as const, values: { colour: "gold" } }],
      ]),
    ),
    context,
  );
  assert.equal(constant.accepted, 0);
});

test("wrong stage, missing hardware and retries cannot disappear into the denominator", () => {
  const [shaders, locks] = [
    SPECIALIST_CASES.find(
      ({ family, expected }) => family === "shader-diagnosis" && expected === "answer",
    ),
    SPECIALIST_CASES.find(({ family }) => family === "recipe-edits"),
  ];
  assert.ok(shaders && locks);
  const candidate = fixtureAnswer(shaders);
  const result = evaluateDevelopment(
    [shaders, locks],
    new Map([
      [
        shaders.id,
        [
          { ...candidate, values: { ...candidate.values, line: 999 }, costMicros: 4 },
          { ...candidate, costMicros: 6 },
        ],
      ],
      [locks.id, [{ ...fixtureAnswer(locks), state: "unsupported", costMicros: 2 }]],
    ]),
    context,
  );
  assert.equal(result.firstAttempt, 0);
  assert.equal(result.repaired, 1);
  assert.equal(result.total, 2);
  assert.equal(result.costPerAcceptedMicros, 12);
  assert.equal(result.results[0]?.firstFail, "localization");
  assert.equal(result.results[1]?.status, "unsupported");
  assert.equal(evaluateDevelopment([locks], new Map(), context).results[0]?.status, "missing");
});
test("blank duration, copied references and false artifact provenance fail", () => {
  const copied = sha256("copied reference"),
    media = Buffer.from("own artifact");
  const artifact = sha256(media);
  const item = developmentCase("visual-evidence", 8, "Return an original moving fixture.", [
    {
      id: "capture",
      checks: [{ kind: "artifact", key: "image", medium: "image", forbidden: [copied] }],
    },
    { id: "timing", checks: [{ kind: "frames", key: "trace", count: 2, elapsedMs: 1000 }] },
  ]);
  const candidate = {
    ...fixtureAnswer(item),
    values: {
      image: artifact,
      trace: [
        [0, sha256("a")],
        [1000, sha256("b")],
      ],
    },
  };
  const host = {
    ...context,
    artifact: () => ({
      digest: artifact,
      bytes: media,
      medium: "image" as const,
      caseId: item.id,
      revision: context.revision,
      seed: item.seed,
      version: item.version,
    }),
  };
  assert.equal(evaluateDevelopment([item], new Map([[item.id, [candidate]]]), host).accepted, 1);
  for (const [image, trace] of [
    [copied, candidate.values.trace],
    [
      artifact,
      [
        [0, sha256("a")],
        [1000, sha256("a")],
      ],
    ],
    [
      artifact,
      [
        [0, sha256("a")],
        [400, sha256("b")],
      ],
    ],
  ] as const) {
    const report = evaluateDevelopment(
      [item],
      new Map([[item.id, [{ ...candidate, values: { image, trace } }]]]),
      host,
    );
    assert.equal(report.accepted, 0);
  }
  assert.equal(
    evaluateDevelopment([item], new Map([[item.id, [{ ...candidate, seed: 9 }]]]), host).results[0]
      ?.firstFail,
    "provenance",
  );
});
