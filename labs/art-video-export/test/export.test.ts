import assert from "node:assert/strict";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { calibration, exportVideo, inspectVideoFile } from "../src/export.ts";
import {
  asVideoSource,
  checkFrameProvenance,
  checkResume,
  incompleteSequence,
  restoreVideoProject,
  videoProject,
} from "../src/source.ts";
import { admitTools, fileDigest } from "../src/tools.ts";
import { movingClip } from "./fixtures.ts";
import { compileStoryboard } from "../../../packages/art-storyboard/src/timeline.ts";
import type { MotionControls } from "../src/motion-controls.ts";

const fixtureTools = process.env["GART_RUN_MEDIA"] === "1";
const rates = [
  { numerator: 24, denominator: 1 },
  { numerator: 30000, denominator: 1001 },
];
async function pinned() {
  const encoder = "/usr/bin/ffmpeg",
    probe = "/usr/bin/ffprobe";
  return {
    profile: "original-fixture-only",
    encoder: { path: encoder, digest: await fileDigest(encoder) },
    probe: { path: probe, digest: await fileDigest(probe) },
  };
}

test("sequence fallback is incomplete, uses real pixels and validates a resumable prefix", () => {
  const { source } = movingClip({ numerator: 24, denominator: 1 });
  const fallback = incompleteSequence(source);
  assert.equal(fallback.status, "incomplete_sequence");
  const frames = [...fallback.frames()];
  assert.equal(frames.length, 48);
  assert.notEqual(frames[0]?.digest, frames.at(-1)?.digest);
  const resume = {
    source: source.digest,
    frameDigests: frames.slice(0, 4).map(({ rgbDigest }) => rgbDigest),
  };
  checkResume(source, resume);
  assert.equal(incompleteSequence(source, resume).frames().next().value?.index, 4);
  assert.throws(() => checkResume(source, { ...resume, source: "stale" }), /stale_video_resume/u);
  assert.throws(
    () => checkResume(source, { ...resume, frameDigests: ["sha256:" + "c".repeat(64)] }),
    /stale_video_resume/u,
  );
});

test("cancellation, out-of-scope rights and unapproved tools preserve an empty publication folder", async (t) => {
  const { source } = movingClip({ numerator: 24, denominator: 1 });
  const root = await mkdtemp(join(tmpdir(), "gart-video-denial-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bad = { path: "/unavailable", digest: "stale" };
  const pins = { profile: "test", encoder: bad, probe: bad };
  const base = {
    root,
    name: "denied",
    pins,
    approved: () => false,
    rights: { source: source.approvedBrief, localDerivative: true },
    wallMs: 1000,
    audio: null,
  };
  await assert.rejects(exportVideo(source, base), /media_profile_unqualified/u);
  await assert.rejects(
    exportVideo(source, { ...base, rights: { ...base.rights, localDerivative: false } }),
    /video_export_denied/u,
  );
  await assert.rejects(exportVideo(source, { ...base, signal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  assert.deepEqual(await readdir(root), []);
});

for (const rate of rates)
  for (const withAudio of [false, true])
    test(
      `actual FFV1 decoded at ${rate.numerator}/${rate.denominator} ${withAudio ? "with PCM" : "silent"}`,
      { skip: fixtureTools ? false : "requires the opt-in fixed original FFmpeg fixture profile" },
      async (t) => {
        const root = await mkdtemp(join(tmpdir(), "gart-video-native-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const { source } = movingClip(rate);
        const pins = await pinned();
        const result = await exportVideo(source, {
          root,
          name: "crossing",
          pins,
          approved: (candidate) => candidate.profile === pins.profile,
          wallMs: 30000,
          audio: withAudio ? calibration(source, 24) : null,
          rights: { source: source.approvedBrief, localDerivative: true },
        });
        assert.equal(result.decoded.frames, 48);
        assert.ok(result.decoded.maxDriftSeconds <= 0.00051);
        assert.equal(result.decoded.pixels, "exact-rgb24");
        assert.notEqual(result.decoded.first, result.decoded.last);
        assert.equal(result.decoded.audio === null, !withAudio);
        assert.equal(
          result.decoded.audio?.samples,
          withAudio ? Math.round(((48 * rate.denominator) / rate.numerator) * 48000) : undefined,
        );
        assert.equal(await fileDigest(result.file), result.output);
        assert.equal(
          await fileDigest(join(root, "crossing", "project.json")),
          result.provenance.project,
        );
        assert.equal(result.provenance.renderer.version, 2);
        assert.deepEqual(result.provenance.frameRange, { start: 0, endExclusive: 48 });
        await access(result.file);
        assert.deepEqual(await readdir(root), ["crossing"]);
        const tidy = (await readdir(join(root, "crossing"))).sort();
        assert.deepEqual(tidy, ["captions.json", "manifest.json", "project.json", "video.mkv"]);
        assert.match(
          await readFile(join(root, "crossing", "project.json"), "utf8"),
          /Kite crosses the ground/u,
        );
      },
    );

test(
  "flat sequences, short frames and repeated loop endpoints cannot be published",
  {
    skip: fixtureTools ? false : "requires the opt-in fixed original FFmpeg fixture profile",
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "gart-video-fault-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { source } = movingClip({ numerator: 24, denominator: 1 });
    const pins = await pinned();
    const options = {
      root,
      name: "fault",
      pins,
      approved: () => true,
      wallMs: 30000,
      audio: null,
      rights: { source: source.approvedBrief, localDerivative: true },
    };
    await assert.rejects(
      exportVideo(
        { ...source, makeFrame: () => new Uint8Array(source.width * source.height * 3) },
        options,
      ),
      /blank_video/u,
    );
    await assert.rejects(
      exportVideo({ ...source, makeFrame: () => new Uint8Array(4) }, options),
      /invalid_rgb_frame/u,
    );
    await assert.rejects(
      exportVideo({ ...source, makeFrame: () => source.makeFrame(0) }, options),
      /frozen_requested_motion/u,
    );
    await assert.rejects(
      exportVideo(
        { ...source, loop: true, makeFrame: (i) => source.makeFrame(i === 47 ? 0 : i) },
        options,
      ),
      /duplicate_loop_boundary/u,
    );
    assert.deepEqual(await readdir(root), []);
  },
);

test(
  "an independently inspected truncated container is refused",
  {
    skip: fixtureTools ? false : "requires the opt-in fixed original FFmpeg fixture profile",
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "gart-video-truncated-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { source } = movingClip({ numerator: 24, denominator: 1 });
    const pins = await pinned();
    const options = {
      root,
      name: "original",
      pins,
      approved: () => true,
      wallMs: 30000,
      audio: null,
      rights: { source: source.approvedBrief, localDerivative: true },
    };
    const result = await exportVideo(source, options);
    const bytes = await readFile(result.file);
    await writeFile(join(root, "derivative.mkv"), bytes.subarray(0, Math.floor(bytes.length / 2)));
    const signal = AbortSignal.timeout(15000);
    const tools = await admitTools(pins, () => true, root, signal);
    const expected = [...incompleteSequence(source).frames()].map(({ rgbDigest }) => rgbDigest);
    await assert.rejects(
      inspectVideoFile(tools, root, source, expected, null, signal),
      /media_tool_failed|decoded_frame_count_mismatch/u,
    );
  },
);

test("editable project round-trips and rejects substituted evidence or a changed renderer", () => {
  const { source } = movingClip({ numerator: 24, denominator: 1 });
  const digests = [...incompleteSequence(source).frames()].map(({ rgbDigest }) => rgbDigest);
  const project = checkFrameProvenance(source, digests);
  assert.deepEqual(restoreVideoProject(project).makeFrame(17), source.makeFrame(17));
  assert.throws(
    () => checkFrameProvenance(source, [...digests.slice(1), digests[0] ?? ""]),
    /video_frame_provenance_mismatch/u,
  );
  assert.throws(
    () => restoreVideoProject({ ...project, source: "sha256:" + "a".repeat(64) }),
    /video_project_mismatch/u,
  );
  assert.throws(
    () => restoreVideoProject({ ...project, renderer: { ...project.renderer, version: 1 as 2 } }),
    /video_renderer_unavailable/u,
  );
});

test("the approved fixed-tick gesture is part of the project and controls real rendered pixels", () => {
  const { layout, story, source } = movingClip({ numerator: 30000, denominator: 1001 });
  const motion: MotionControls = {
    version: 1,
    trace: {
      version: 1,
      tickRate: 120,
      ticks: 193,
      seed: 10,
      initialViewport: [96, 64],
      events: [
        { kind: "touch", phase: "down", id: 0, x: 49000, y: 200, tick: 7, order: 0 },
        { kind: "touch", phase: "up", id: 0, x: 49000, y: 200, tick: 60, order: 1 },
      ],
    },
    bindings: [{ target: "kite", channel: "y", input: "displacement", gain: 0.14 }],
  };
  const tracked = asVideoSource(layout, compileStoryboard(story), motion);
  assert.notEqual(tracked.digest, source.digest);
  assert.deepEqual(tracked.makeFrame(0), source.makeFrame(0));
  assert.notDeepEqual(tracked.makeFrame(11), source.makeFrame(11));
  assert.deepEqual(restoreVideoProject(videoProject(tracked)).makeFrame(11), tracked.makeFrame(11));
  assert.throws(() => {
    const locked = {
      ...layout,
      layers: layout.layers.map((layer) => ({ ...layer, locked: true })),
    };
    asVideoSource(locked, compileStoryboard(story), motion);
  }, /locked_motion_layer/u);
  const { trace } = motion;
  const lost = asVideoSource(layout, compileStoryboard(story), {
    ...motion,
    trace: {
      ...trace,
      events: [
        { kind: "context", state: "lost", tick: 12, order: 0 },
        { kind: "context", state: "restored", tick: 28, order: 1 },
      ],
    },
  });
  assert.throws(() => lost.makeFrame(4), /motion_context_unavailable/u);
  assert.doesNotThrow(() => lost.makeFrame(8));
});
