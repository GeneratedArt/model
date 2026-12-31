"""Generate and inspect original development fixtures. Local directory must be new."""

import argparse
import json
from pathlib import Path
from corpus import Access, export, manifest, materialize, records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    fixtures = records()
    split = manifest(fixtures)
    if args.output is not None:
        data = export(
            fixtures,
            split,
            "index",
            "writer",
            lambda: Access(0, split["digest"], lambda _record, grant: grant.allowed),
        )
        materialize(data, args.output)
    print(
        json.dumps(
            {
                key: value
                for key, value in split.items()
                if key not in {"assignments", "records"}
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
