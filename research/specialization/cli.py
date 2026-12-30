"""Read an offline study manifest and report a dry analysis."""

import argparse
import json
from pathlib import Path

from analysis import ExperimentProposal, Outcome, RunIdentity, Sample, Study, analyze, validate_proposal


def load_study(manifest: dict) -> dict:
    if set(manifest) - {"schema_version", "study", "samples", "outcomes", "proposal"} or (
        type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1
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
        validate_proposal(ExperimentProposal(**manifest["proposal"]), study, samples)
        report["proposal_valid"] = True
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    try:
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        report = load_study(manifest)
    except (OSError, KeyError, TypeError, ValueError, RecursionError):
        parser.exit(2, "invalid_study_manifest\n")
    print(json.dumps(report, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
