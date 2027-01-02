from dataclasses import replace
import json
import os
import unittest

from policy import (
    assess,
    Decision,
    dependency_digest,
    withdrawal_impact,
    Model,
    Order,
    PrintTerms,
    print_allocations,
    print_terms_digest,
    Refusal,
    RightsRequest,
    verify_token_signal,
    U256,
)

AT = "2026-03-01T00:00:00.000Z"
EXP = "2026-03-02T00:00:00.000Z"
EVIDENCE = "sha256:" + "a" * 64
GRAPH = "sha256:" + "b" * 64
POLICY = "rights-policy/1.8.0"


class RightsTests(unittest.TestCase):
    def setUp(self):
        self.request = RightsRequest(
            "derivative", "release-1", "GB", AT, ("artwork", "r1"), (("texture", "r3"),)
        )
        self.model = Model(
            "original-model",
            "release-1",
            "weights-r1",
            "license-r1",
            "independently-reviewed",
            EVIDENCE,
        )
        self.decisions = tuple(
            Decision(
                subject,
                revision,
                "transform",
                "GB",
                POLICY,
                GRAPH,
                EVIDENCE,
                "eligible",
                AT,
                EXP,
            )
            for subject, revision in (
                self.request.artwork,
                *self.request.assets,
                (self.model.subject, self.model.artifact),
            )
        )

    def assess(
        self,
        request=None,
        model=None,
        decisions=None,
        verify=lambda _e: True,
        chain=False,
        verify_model=lambda _model, _territory, _at: True,
    ):
        return assess(
            request or self.request,
            model or self.model,
            self.decisions if decisions is None else decisions,
            expected_policy=POLICY,
            expected_graph=GRAPH,
            verify=verify,
            chain_available=chain,
            verify_model=verify_model,
        )

    def test_rights_engine_projection_checks_exact_purpose_when_provided(self):
        fixture = os.environ.get("GENERATEDART_TEST_RIGHTS_PROJECTION")
        if fixture is None:
            self.skipTest(
                "TypeScript rights projection supplied by the pnpm integration test"
            )
        evidence = Decision(**json.loads(fixture))
        self.assertEqual(evidence.purpose, "transform")
        self.assertEqual(evidence.outcome, "eligible")
        request = RightsRequest(
            "derivative",
            "fixture-release",
            "GB",
            AT,
            (evidence.subject, evidence.revision),
            (),
        )
        result = assess(
            request,
            None,
            [evidence],
            expected_policy=evidence.policy,
            expected_graph=evidence.graph_digest,
            verify=lambda known: known == evidence,
        )
        self.assertEqual(result["outcome"], "eligible-for-simulation")
        self.assertIn(evidence.digest, result["decisions"])

    def test_model_approval_shape_does_not_authorize_model_use(self):
        for verifier in (None, lambda _model, _territory, _at: False):
            receipt = self.assess(verify_model=verifier)
            self.assertEqual(receipt["outcome"], "withhold")
            self.assertIn("model_terms_pending", receipt["reasons"])

    def test_exact_purpose_and_immutable_receipt(self):
        result = self.assess()
        self.assertEqual(result["outcome"], "eligible-for-simulation")
        self.assertEqual(result, self.assess(decisions=tuple(reversed(self.decisions))))
        changed = self.assess(model=replace(self.model, release="release-2"))
        self.assertNotEqual(changed["digest"], result["digest"])
        self.assertIn("release_mismatch", changed["reasons"])
        self.assertEqual(result["outcome"], "eligible-for-simulation")
        self.assertIn(
            "model_terms_pending",
            self.assess(model=replace(self.model, artist_approval=None))["reasons"],
        )

    def test_withdrawal_dispute_missing_and_expiry(self):
        for decision in (
            replace(self.decisions[0], outcome="denied"),
            replace(self.decisions[0], outcome="pending_review"),
            replace(self.decisions[0], expires_at=AT),
            replace(self.decisions[0], graph_digest=EVIDENCE),
            replace(self.decisions[0], purpose="display"),
        ):
            with self.subTest(decision=decision):
                self.assertEqual(
                    self.assess(decisions=(decision, *self.decisions[1:]))["outcome"],
                    "withhold",
                )
        self.assertIn("rights_stale", self.assess(verify=lambda _: False)["reasons"])
        self.assertIn(
            "chain_state_unavailable",
            self.assess(request=replace(self.request, action="mint-simulation"))[
                "reasons"
            ],
        )
        with self.assertRaisesRegex(Refusal, "conflicting_decision"):
            self.assess(decisions=(*self.decisions, self.decisions[0]))

    def test_historical_impact_tracks_exact_lineage_before_a_withdrawal(self):
        old = self.assess()
        changed = self.assess(model=replace(self.model, artifact="weights-r2"))
        self.assertIn("rights_unavailable", changed["reasons"])
        affected = withdrawal_impact(
            [old, changed, old, {**old, "inputBindings": []}],
            {dependency_digest(self.model.subject, self.model.artifact, "transform")},
            lambda receipt: receipt in (old, changed),
        )
        self.assertEqual(affected["affected"], [old["digest"]])
        self.assertEqual(affected["revalidationRequired"], 1)
        self.assertFalse(affected["newUseAuthorized"])
        self.assertEqual(old["outcome"], "eligible-for-simulation")
        self.assertNotIn(self.model.subject, json.dumps(affected))
        self.assertEqual(
            withdrawal_impact([old], {dependency_digest(self.model.subject, self.model.artifact, "training")},
                              lambda _: True)["affected"], []
        )

    def test_print_terms_change_partial_refund_rounding_and_unknown_payee(self):
        terms = PrintTerms(
            "terms-1",
            "release-1",
            "GBP",
            (("artist", 7000), ("publisher", 3000)),
            "artist",
            EVIDENCE,
        )
        print_scope = replace(self.request, action="print")
        decisions = tuple(
            replace(evidence, purpose="physical-reproduction")
            for evidence in self.decisions
        )
        rights = self.assess(print_scope, decisions=decisions)
        order = Order(
            "release-1", print_terms_digest(terms), "GBP", 121, 20, rights["digest"]
        )
        verify = {
            "confirm_terms": lambda value: value.signed_terms == EVIDENCE,
            "confirm_rights": lambda receipt: receipt == rights,
            "valid_payees": frozenset({"artist", "publisher"}),
        }
        simulated = print_allocations(order, terms, rights, **verify)
        self.assertEqual(
            print_allocations(
                order, terms, rights, **{**verify, "confirm_rights": lambda _: False}
            )["outcome"],
            "rights_pending",
        )
        self.assertEqual(simulated["allocations"], [("artist", 71), ("publisher", 30)])
        self.assertEqual(sum(amount for _, amount in simulated["allocations"]), 101)
        self.assertEqual(
            print_allocations(
                order, replace(terms, revision="terms-2"), rights, **verify
            )["outcome"],
            "terms_pending",
        )
        self.assertEqual(
            print_allocations(
                order, replace(terms, signed_terms=None), rights, **verify
            )["allocations"],
            [],
        )
        self.assertEqual(
            print_allocations(order, terms, rights, disputed={"publisher"}, **verify)[
                "outcome"
            ],
            "allocation_pending",
        )
        self.assertEqual(
            print_allocations(
                order, terms, rights, **{**verify, "valid_payees": {"artist"}}
            )["outcome"],
            "allocation_pending",
        )
        malformed = replace(terms, split=(("artist", 6000), ("publisher", 1000)))
        with self.assertRaisesRegex(Refusal, "split_sum"):
            print_allocations(
                replace(order, terms_digest=print_terms_digest(malformed)),
                malformed,
                rights,
                **verify,
            )

    def test_wei_is_separate_and_requires_the_independent_contract_oracle(self):
        data = json.loads(
            os.environ.get(
                "GENERATEDART_TEST_CONTRACT_VECTORS", "[[101, 333, 3], [3, 5000, 1]]"
            )
        )
        for wei, bps, expected in data:
            self.assertEqual(
                verify_token_signal(wei, bps, expected)["amount"], expected
            )
            self.assertEqual(verify_token_signal(wei, bps, expected)["unit"], "wei")
        with self.assertRaisesRegex(Refusal, "wei_overflow"):
            verify_token_signal(U256, 2, None)
        with self.assertRaisesRegex(Refusal, "independent_oracle_required"):
            verify_token_signal(101, 333, 4)
        with self.assertRaisesRegex(Refusal, "token_unit"):
            verify_token_signal(101.0, 333, 3)


if __name__ == "__main__":
    unittest.main()
