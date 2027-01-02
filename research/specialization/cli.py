"""Read an offline study manifest and report a dry analysis."""

import argparse
import json
from pathlib import Path

from analysis import (
    ExperimentProposal, Outcome, RunIdentity, Sample, Study, analyze, assess_proposal, validate_proposal,
)

MAX_MANIFEST_BYTES = 16 * 1024**2


def load_study(manifest: dict) -> dict:
    if set(manifest) - {"schema_version", "study", "samples", "outcomes", "proposal"} or (
        type(manifest["schema_version"]) is not int or manifest["schema_version"] not in (1, 2)
    ):
        raise ValueError("invalid study version")

    def with_identity(record):
        return {**record, "identity": RunIdentity(**record["identity"])}

    study = Study(**with_identity(manifest["study"]))
    samples = tuple(Sample(**row) for row in manifest["samples"])
    outcomes = tuple(
        Outcome(**{**row, "run": RunIdentity(**row["run"])}) for row in manifest["outcomes"]
    )
    report = analyze(study, samples, outcomes)
    if "proposal" in manifest:
        proposal = ExperimentProposal(**manifest["proposal"])
        if manifest["schema_version"] == 2:
            report["proposal"] = assess_proposal(proposal, study, samples, outcomes)
        else:
            validate_proposal(proposal, study, samples)
        report["proposal_valid"] = True
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    try:
        with args.manifest.open("rb") as source:
            data = source.read(MAX_MANIFEST_BYTES + 1)
        if len(data) > MAX_MANIFEST_BYTES:
            raise ValueError("study_manifest_budget")
        manifest = json.loads(data.decode("utf-8"))
        report = load_study(manifest)
    except (OSError, KeyError, TypeError, ValueError, RecursionError):
        parser.exit(2, "invalid_study_manifest\n")
    print(json.dumps(report, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
