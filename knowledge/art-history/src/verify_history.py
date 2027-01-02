"""Verify public source snapshots supplied by an authorized local operator."""

from argparse import ArgumentParser
import json
import os
from pathlib import Path
import stat

from art_history import Graph, Refusal


def local_reader(directory):
    root = Path(directory).resolve(strict=True)
    if not root.is_dir():
        raise Refusal("source_directory_unavailable")

    def read(source):
        path = root / (source.id + ".source")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise OSError("source_not_regular")
            return handle.read(8_388_609)

    return read


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("claim", nargs="+")
    parser.add_argument("--withdraw-source", action="append", default=[])
    args = parser.parse_args()
    try:
        graph = Graph.load(withdrawals=args.withdraw_source)
        reader = local_reader(args.directory)
        rows = [graph.verify_sources(claim, reader) for claim in args.claim]
        print(json.dumps({"records": rows}, ensure_ascii=True))
        return 0 if all(row["status"] == "verified-bytes" for row in rows) else 3
    except (OSError, Refusal):
        parser.exit(2, "history_verification_refused\n")


if __name__ == "__main__":
    raise SystemExit(main())
