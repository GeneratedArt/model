from dataclasses import replace
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from cases import Harness, control_for, job
from image_study import diffusion_worker, image_request
from media_port import MotionPlan, Refused, digest, run, verified_frames, wire
from prepared_pipeline import PreparedPipeline
from video_study import video_request, wan_worker


class StubFrame:
    mode = "RGB"
    size = (32, 32)

    def __init__(self, value=0):
        self.value = value

    def tobytes(self):
        return bytes((self.value, 100, 120)) * 32 * 32


class PreparedCases(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.harness = Harness(Path(temporary.name))
        self.calls = []

    def fixture(self, mode="direct-image", prompt=b"Onus in green"):
        raw = job(mode)
        raw["prompt"] = digest(prompt)
        raw["recipe"]["family"] = "local-diffusion-v1" if mode == "direct-image" else "wan-video-v1"
        if mode == "image-to-video":
            self.harness.data = StubFrame().tobytes()
            raw["control"] = control_for(self.harness.data, "image", 32, "rgb8")
        request = (image_request if mode == "direct-image" else video_request)(wire(raw))

        def pipe(**options):
            self.calls.append(options)
            options["callback_on_step_end"](None, 0, None, {})
            frames = [StubFrame(i) for i in range(request.frames)]
            return SimpleNamespace(images=frames) if mode == "direct-image" else SimpleNamespace(frames=[frames])

        engine = PreparedPipeline(mode, request.recipe, pipe, lambda _: prompt, lambda seed: seed, lambda: 1024,
                                  lambda data, width, height: (digest(data), width, height))
        return request, engine

    def execute(self, request, worker, *, motion=None, read=None):
        def approval(job):
            proof = self.harness.approval(job)
            return replace(proof, motion=motion.identity()) if motion is not None else proof

        return run(request, root=self.harness.path, reserve=self.harness.reserve,
                   read_control=read or self.harness.control, admit=approval, worker=worker, motion=motion,
                   real_enabled=True, now=lambda: self.harness.clock, cancelled=lambda: self.harness.cancel)

    def test_prepared_diffusion_and_video_pipeline_arguments(self):
        for mode in ("direct-image", "text-to-video", "image-to-video"):
            with self.subTest(mode=mode):
                request, engine = self.fixture(mode)
                worker = diffusion_worker(engine) if mode == "direct-image" else wan_worker(engine, mode)
                motion = None if mode == "direct-image" else MotionPlan(
                    request.shot, request.frames, (), ((0, request.frames),))
                output = self.execute(request, worker, motion=motion)
                captured = (self.harness.path / output.artifact).read_bytes()
                self.assertEqual(len(verified_frames(request, output, captured)), request.frames)
                self.assertEqual(output.peak_bytes, 1024)
                args = self.calls[-1]
                self.assertEqual(args["generator"], request.seed)
                self.assertEqual(args["guidance_scale"], 2.5)
                self.assertEqual(args["negative_prompt"], "red")
                self.assertEqual(args.get("num_frames"), request.frames if mode != "direct-image" else None)
                self.assertEqual("image" in args, mode == "image-to-video")
                self.assertEqual(output.lineage.inputs, request.inputs)
                self.assertEqual(output.lineage.seed, request.seed)
                with self.assertRaisesRegex(Refused, "artifact_evidence_mismatch"):
                    verified_frames(request, replace(output, frames=()), captured)

    def test_rejects_mismatched_profiles_unverified_prompts_excess_memory_and_wrong_frames(self):
        request, engine = self.fixture()
        for change, reason in (
            ({"recipe": replace(engine.recipe, steps=50)}, "pipeline_profile_mismatch"),
            ({"read_prompt": lambda _: b"substituted"}, "prompt_bytes_mismatch"),
            ({"peak_memory": lambda: request.limits.peak_bytes + 1}, "out_of_memory"),
            ({"generate": lambda **_: SimpleNamespace(images=[])}, "invalid_pipeline_frames"),
        ):
            with self.subTest(reason=reason):
                with self.assertRaisesRegex(Refused, reason):
                    self.execute(request, diffusion_worker(replace(engine, **change)))
                self.assertEqual(self.harness.leases, 0)
                self.assertEqual(list(self.harness.path.iterdir()), [])

    def test_grant_expiry_while_waiting_prevents_pipeline_dispatch(self):
        from contextlib import contextmanager

        request, engine = self.fixture()
        self.harness.proof_change = {"expires_at": 1}

        @contextmanager
        def delayed_lease(_):
            self.harness.clock = 2
            yield

        self.harness.reserve = delayed_lease
        with self.assertRaisesRegex(Refused, "admission_unverified"):
            self.execute(request, diffusion_worker(engine))
        self.assertEqual(self.calls, [])
        self.assertEqual(list(self.harness.path.iterdir()), [])

    def test_exact_v2_conditioning_and_locked_mask_pixels(self):
        source = bytes([77, 120, 110]) * (32 * 32)
        mask = bytes([255] * 100 + [0] * (32 * 32 - 100))
        guide = bytes([96] * (32 * 32))
        for role, rgb, grey in (("image", source, None), ("mask", source, mask),
                                ("edge", None, guide), ("depth", None, guide)):
            with self.subTest(role=role):
                normal, engine = self.fixture()
                raw = json.loads(normal.canonical)
                raw.update(version=2, source=None if rgb is None else control_for(rgb, "image", 32, "rgb8"),
                           strength_milli=None if rgb is None else 750,
                           control=None if grey is None else control_for(grey, role, 32, "gray8"))
                raw["limits"]["working_bytes"] = 8192
                if role in {"edge", "depth"}:
                    with self.assertRaisesRegex(Refused, "unpinned_recipe"):
                        image_request(wire(raw))
                    raw["recipe"]["components"]["conditioner"] = digest(b"synthetic extra component pin")
                request = image_request(wire(raw))
                engine = replace(engine, recipe=request.recipe, conditioning=role,
                                 condition_guide=lambda data, w, h: (digest(data), w, h))
                payloads = {digest(item): item for item in (rgb, grey) if item is not None}
                result = self.execute(request, diffusion_worker(engine),
                                      read=lambda item: payloads[item.artifact])
                pixels = (self.harness.path / result.artifact).read_bytes()
                self.assertEqual(verified_frames(request, result, pixels), (pixels,))
                kwargs = self.calls[-1]
                self.assertEqual(kwargs["image"][0], digest(rgb if rgb is not None else grey))
                self.assertEqual(kwargs.get("strength"), 0.75 if rgb is not None else None)
                self.assertEqual("height" in kwargs, role != "image")
                self.assertEqual("mask_image" in kwargs, role == "mask")
                if role == "mask":
                    self.assertEqual(pixels[:300], StubFrame().tobytes()[:300])
                    self.assertEqual(pixels[300:], source[300:])
                self.harness.proof_change = {"inputs": ()}
                with self.assertRaisesRegex(Refused, "admission_unverified"):
                    self.execute(request, diffusion_worker(engine),
                                 read=lambda _: self.fail("read before input-rights approval"))
                self.harness.proof_change = {}

    def test_approved_motion_excludes_cuts_and_refuses_a_repeated_shot(self):
        request, engine = self.fixture("text-to-video")
        worker = wan_worker(engine, request.mode)
        with self.assertRaisesRegex(Refused, "approved_motion_plan_required"):
            self.execute(request, worker)
        manifest = {"version": 1, "shot": request.shot, "frames": request.frames,
                    "cuts": [4], "moving": [[0, 4], [4, 8]]}
        motion = MotionPlan.from_storyboard(manifest, request)
        with self.assertRaisesRegex(Refused, "motion_plan_mismatch"):
            MotionPlan.from_storyboard(dict(manifest, moving=[[2, 6]]), request)
        frozen_after_cut = replace(engine, generate=lambda **_: SimpleNamespace(
            frames=[[StubFrame(i) for i in range(4)] + [StubFrame(21)] * 4]))
        with self.assertRaisesRegex(Refused, "frozen_requested_motion"):
            self.execute(request, wan_worker(frozen_after_cut, request.mode), motion=motion)
        self.assertEqual(self.harness.leases, 0)
        self.assertEqual(list(self.harness.path.iterdir()), [])
        result = self.execute(request, worker, motion=motion)
        self.assertEqual(result.lineage.motion, motion.identity())

    def test_mask_must_offer_a_nonempty_binary_edit_area(self):
        source = StubFrame().tobytes()
        normal, engine = self.fixture()
        engine = replace(engine, conditioning="mask", condition_guide=lambda *_: self.fail("unexpected decode"))
        for value, reason in ((0, "empty_edit_mask"), (127, "nonbinary_edit_mask")):
            mask = bytes([value]) * 1024
            raw = json.loads(normal.canonical)
            raw.update(version=2, source=control_for(source, "image", 32, "rgb8"), strength_milli=500,
                       control=control_for(mask, "mask", 32, "gray8"))
            raw["limits"]["working_bytes"] = 8192
            request = image_request(wire(raw))
            with self.assertRaisesRegex(Refused, reason):
                self.execute(request, diffusion_worker(engine),
                             read=lambda item: source if item.role == "image" else mask)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.harness.leases, 0)
        self.assertEqual(list(self.harness.path.iterdir()), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
