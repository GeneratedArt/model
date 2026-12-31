from pathlib import Path
import tempfile
import unittest

from cases import Harness, control_for, job
from image_study import CANDIDATE, compare_image, image_request
from media_port import MockTensor, Refused, wire


class ImageCases(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.harness=Harness(Path(tmp.name))

    def test_seeded_replay_at_two_approved_fixture_sizes(self):
        for size in (512,1024):
            candidate=job(size=size)
            request=image_request(wire(candidate))
            observed=self.harness.invoke(request)
            repeat=self.harness.invoke(request)
            self.assertEqual(observed,repeat)
            self.assertEqual(observed.evidence_class,"synthetic")
            artifact=(self.harness.path/observed.artifact).read_bytes()
            self.assertEqual(len(artifact),size*size*3)
            report=compare_image(request=request,observed=artifact, reference=artifact,
                intended_counts={"form":3},captured_counts={"form":1},editable_layers=0,
                evidence_class=observed.evidence_class,background=(20,30,44))
            self.assertEqual(report["subject_count_failures"],("form",))
            self.assertFalse(report["blank"])
            candidate["seed"]+=1
            changed=self.harness.invoke(image_request(wire(candidate)))
            self.assertNotEqual(changed.digest,observed.digest)

    def test_invalid_inputs_refuse_before_allocation(self):
        for changes,reason in (
            ({"mode":"code"},"method_not_selected"),
            ({"unknown":True},"unknown_request_setting"),
            ({"prompt":"https://example.invalid/fixture"},"unresolved_reference_or_rights"),
            ({"rights":None},"unresolved_reference_or_rights"),
            ({"width":2048},"invalid_dimensions_or_seed"),
        ):
            with self.subTest(changes=changes):
                with self.assertRaisesRegex(Refused,reason):
                    image_request(wire({**job(),**changes}))
        self.assertEqual(self.harness.reads,0)
        self.assertEqual(self.harness.leases,0)

    def test_mask_is_admitted_by_hash_before_use(self):
        raw=bytes(32*32)
        candidate=job()
        candidate["control"]=control_for(raw,"mask",32,"gray8")
        request=image_request(wire(candidate))
        with self.assertRaisesRegex(Refused,"control_bytes_mismatch"):
            self.harness.invoke(request)
        self.harness.data=raw
        output=self.harness.invoke(request)
        self.assertEqual((self.harness.path/output.artifact).read_bytes(),bytes((20,30,44))*32*32)
        candidate["control"]["format"]="jpeg"
        with self.assertRaisesRegex(Refused,"control_shape_or_format"):
            image_request(wire(candidate))

    def test_real_candidate_defaults_off(self):
        self.assertFalse(CANDIDATE["enabled"])
        candidate=job()
        candidate["recipe"]["family"]="local-diffusion-v1"
        with self.assertRaisesRegex(Refused,"local_adapter_disabled"):
            self.harness.invoke(image_request(wire(candidate)))

    def test_failures_cancel_and_release(self):
        candidate=job()
        candidate["limits"]["peak_bytes"]=1
        with self.assertRaisesRegex(Refused,"out_of_memory"):
            self.harness.invoke(image_request(wire(candidate)))
        request=image_request(wire(job()))
        self.harness.proof_change={"locality_enforced":False}
        with self.assertRaisesRegex(Refused,"admission_unverified"):
            self.harness.invoke(request)
        self.harness.proof_change={}
        self.harness.deny=True
        with self.assertRaisesRegex(Refused,"capacity_denied"):
            self.harness.invoke(request)
        self.harness.deny=False
        harness=self.harness
        class CancelDuring(MockTensor):
            def frames(self, request, control, check):
                yield from super().frames(request,control,check)
                harness.cancel=True
                check()
        with self.assertRaisesRegex(Refused,"cancelled"):
            harness.invoke(request,CancelDuring())
        self.assertEqual(harness.leases,0)
        self.assertEqual(list(harness.path.iterdir()),[])


if __name__ == "__main__":
    unittest.main(verbosity=2)
