from dataclasses import replace
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from cases import Harness, control_for, job
from image_study import diffusion_worker, image_request
from media_port import Refused, digest, run, verified_frames, wire
from prepared_pipeline import PreparedPipeline
from video_study import video_request, wan_worker


class StubFrame:
    mode = "RGB"
    size = (32, 32)

    def tobytes(self):
        return bytes((0, 100, 120)) * 32 * 32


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
            frames = [StubFrame()] * request.frames
            return SimpleNamespace(images=frames) if mode == "direct-image" else SimpleNamespace(frames=[frames])

        engine = PreparedPipeline(mode, request.recipe, pipe, lambda _: prompt, lambda seed: seed, lambda: 1024,
                                  lambda data, width, height: (digest(data), width, height))
        return request, engine

    def execute(self, request, worker):
        return run(request, root=self.harness.path, reserve=self.harness.reserve,
                   read_control=self.harness.control, admit=self.harness.approval, worker=worker,
                   real_enabled=True, now=lambda: self.harness.clock, cancelled=lambda: self.harness.cancel)

    def test_prepared_diffusion_and_video_pipeline_arguments(self):
        for mode in ("direct-image", "text-to-video", "image-to-video"):
            with self.subTest(mode=mode):
                request, engine = self.fixture(mode)
                worker = diffusion_worker(engine) if mode == "direct-image" else wan_worker(engine, mode)
                output = self.execute(request, worker)
                captured = (self.harness.path / output.artifact).read_bytes()
                self.assertEqual(len(verified_frames(request, output, captured)), request.frames)
                self.assertEqual(output.peak_bytes, 1024)
                args = self.calls[-1]
                self.assertEqual(args["generator"], request.seed)
                self.assertEqual(args["guidance_scale"], 2.5)
                self.assertEqual(args["negative_prompt"], "no-red")
                self.assertEqual(args.get("num_frames"), request.frames if mode != "direct-image" else None)
                self.assertEqual("image" in args, mode == "image-to-video")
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
