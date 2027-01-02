from pathlib import Path
import tempfile
import unittest

from cases import Harness, control_for, job
from capture_study import Calibration, Target, audit_clip
from media_port import MockTensor, MotionPlan, Refused, digest, wire
from video_study import CANDIDATE, Sample, Shot, assess, compare, video_request


class VideoCases(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.harness=Harness(Path(tmp.name))

    def test_both_modes_replay_with_artifact_hashes_and_reviewable_provenance(self):
        for mode in ("text-to-video","image-to-video"):
            candidate=job(mode)
            if mode=="image-to-video":
                self.harness.data=bytes((99,150,71))*32*32
                candidate["control"]=control_for(self.harness.data,"image",32,"rgb8")
            request=video_request(wire(candidate))
            result=self.harness.invoke(request)
            self.assertEqual(result.request,request.identity)
            self.assertEqual(len(result.frames),8)
            self.assertGreater(len(set(result.frames)),1)
            self.assertEqual(result,self.harness.invoke(request))
            self.assertEqual(result.provenance,request.recipe)

    def test_missing_rights_mode_budget_and_timing_fail_closed(self):
        for changes,reason in (
            ({"mode":"code"},"method_not_selected"),
            ({"mode":"image-to-video"},"missing_image_condition"),
            ({"shot":None},"invalid_video_timing"),
            ({"fps":[48,2]},"invalid_video_timing"),
            ({"rights":None},"unresolved_reference_or_rights"),
            ({"limits":{"peak_bytes":8,"working_bytes":1,"milliseconds":1000}},"invalid_media_budget"),
        ):
            with self.subTest(changes=changes):
                with self.assertRaisesRegex(Refused,reason):
                    video_request(wire({**job("text-to-video"),**changes}))
        self.assertFalse(CANDIDATE["enabled"])

    def test_corrupt_worker_output_does_not_leave_partial_artifacts(self):
        class Corrupt(MockTensor):
            def frames(self, request, control, check):
                yield b"bad"
        request=video_request(wire(job("text-to-video")))
        with self.assertRaisesRegex(Refused,"invalid_engine_frame"):
            self.harness.invoke(request,Corrupt())
        self.assertEqual(self.harness.leases,0)
        self.assertEqual(list(self.harness.path.iterdir()),[])

    def test_still_fails_movement_and_cut_is_not_inside_shot_flicker(self):
        shot=Shot(2,2,4,(2,),True,False,1,((1,0.2),),("kite",))
        low=bytes([40])*12
        high=bytes([170])*12
        a=Sample(low,("kite",),0,True,b"bg",())
        b=Sample(high,("kite",),0.2,True,b"bg",())
        still=assess(shot,(a,a,a,a),evidence="synthetic")
        intentional_cut=assess(shot,(a,a,b,b),evidence="synthetic")
        self.assertTrue(still["frozen_motion"])
        self.assertTrue(still["wrong_camera_direction"])
        self.assertEqual(intentional_cut["largest_inside_shot_delta"],0)
        self.assertEqual(compare(intentional_cut,still)["recommendation"],"real_candidate_blocked")
        missing=Sample(high,(),0,False,b"bg",("wrong-colour",))
        anomalous=assess(shot,(a,b,missing,a),evidence="synthetic")
        self.assertFalse(anomalous["frozen_motion"])
        self.assertEqual(anomalous["lost_subject_observations"],1)
        self.assertEqual(anomalous["constraint_failures"],("wrong-colour",))
        self.assertIsNone(anomalous["camera_landmark_error"])

    def test_motion_and_direction_are_evaluated_on_each_side_of_a_cut(self):
        shot=Shot(2,2,4,(2,),True,False,1,(),("kite",))
        def capture(value, x):
            return Sample(bytes([value])*12,("kite",),x,True,b"bg",())
        a,b,c,d=(capture(40,5),capture(60,7),capture(140,0),capture(160,2))
        self.assertFalse(assess(shot,(a,b,c,d),evidence="synthetic")["wrong_camera_direction"])
        still=assess(shot,(a,b,c,c),evidence="synthetic")
        self.assertTrue(still["frozen_motion"])
        self.assertEqual(still["frozen_segments"],(2,))

        key=digest(b"same brief, seed, fps and edit scope")
        left=assess(shot,(a,b,c,d),evidence="observed",match_digest=key)
        wrong=assess(shot,(a,b,c,d),evidence="observed",match_digest=digest(b"different seed"))
        self.assertFalse(compare(left,wrong)["comparable_observations"])
        self.assertTrue(compare(left,left)["comparable_observations"])

    def test_pixel_calibration_detects_frozen_shot_reverse_camera_and_flicker(self):
        size = 32
        jade, amber, ground = (97, 190, 149), (218, 178, 108), (20, 30, 44)
        calibration = Calibration(Target(jade, 4, (5, 10, 25, 16)),
                                  Target(amber, 4, (12, 4, 25, 9)), 20, 4)
        motion = MotionPlan(digest(b"fixture storyboard"), 6, (3,), ((0, 3), (3, 6)))
        shot = Shot(size, size, 6, (3,), True, False, 1, ((0, 0), (2, 2), (3, 0), (5, 2)),
                    ("subject",))
        def image(subject, marker, *, flicker=False):
            output = bytearray(bytes(ground) * size * size)
            for x, y, colour in ((subject, 12, jade), (marker, 5, amber)):
                for row in (y, y + 1):
                    at = (row * size + x) * 3
                    output[at:at+6] = bytes(colour) * 2
            if flicker:
                output[-3:] = bytes((255, 0, 0))
            return bytes(output)

        def audit(frames):
            return audit_clip(shot, motion, frames, calibration, evidence="synthetic", match=digest(b"match"))

        correct = tuple(image(7 + i, 19 - i) for i in (0, 1, 2, 0, 1, 2))
        result = audit(correct)
        self.assertEqual(result["camera_x"], (0, 1, 2, 0, 1, 2))
        self.assertEqual(result["camera_landmark_error"], 0)
        self.assertFalse(result["wrong_camera_direction"])
        self.assertEqual(result["frozen_requested_intervals"], ())
        self.assertEqual(result["background_drift"], 0)
        frozen = correct[:3] + (correct[3],) * 3
        self.assertEqual(audit(frozen)["frozen_requested_intervals"], (3,))
        self.assertEqual(audit(frozen)["calibrated_static_intervals"], [3])
        reverse = correct[:3] + tuple(image(7 + i, 19 + i) for i in (0, 1, 2))
        self.assertTrue(audit(reverse)["wrong_camera_direction"])
        bad = audit((*correct[:5], image(9, 17, flicker=True)))
        self.assertGreater(bad["background_drift"], 0)
        self.assertIn("red-present", bad["constraint_failures"])
        flicker_without_motion = audit((*frozen[:5], image(7, 19, flicker=True)))
        self.assertEqual(flicker_without_motion["frozen_requested_intervals"], ())
        self.assertEqual(flicker_without_motion["calibrated_static_intervals"], [3])


if __name__=="__main__":
    unittest.main(verbosity=2)
