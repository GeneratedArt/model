"""Run the standalone native Python suites, refusing empty test selections."""

from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[1]
SUITES = (HERE, NATIVE / "python/runtime", NATIVE / "python/runtime-trust")


def main(argv: list[str]) -> int:
    if len(argv) > 1:
        return 2
    roots = (Path(argv[0]).resolve(),) if argv else SUITES
    ok = True
    for root in roots:
        suite = unittest.defaultTestLoader.discover(str(root))
        if not suite.countTestCases():
            print(f"No Python tests discovered in {root.name}", file=sys.stderr)
            return 1
        if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
