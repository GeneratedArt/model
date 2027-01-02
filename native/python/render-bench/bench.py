"""Independent, fixed-width CPU rendering workloads and a qualified-backend evidence gate."""
import argparse
import hashlib
import json
import math
import resource
import statistics
import subprocess
import time

SIZES = ((32, 24), (64, 48), (128, 96))
REPEATS = 20
SEED = 17


def workload(width: int, height: int, complexity: int) -> bytes:
    if (width, height) not in SIZES or complexity not in (1, 2):
        raise ValueError("unapproved_benchmark_workload")
    rows = [bytearray((31*(y*width+x)+7*y+SEED)%251 for x in range(width)) for y in range(height)]
    across = [bytearray((row[max(0,x-1)]+2*row[x]+row[min(width-1,x+1)])//4
                        for x in range(width)) for row in rows]
    if complexity == 1:
        return b"".join(across)
    return bytes((across[max(0,y-1)][x]+2*across[y][x]+across[min(height-1,y+1)][x])//4
                 for y in range(height) for x in range(width))


def matrix(repeats: int = REPEATS) -> list:
    if type(repeats) is not int or not REPEATS <= repeats <= 40:
        raise ValueError("unapproved_sample_count")
    cases=[]
    for width, height in SIZES:
        for complexity in (1,2):
            start=time.perf_counter_ns()
            golden=workload(width,height,complexity)
            cold=time.perf_counter_ns()-start
            timings=[]
            for _ in range(repeats):
                start=time.perf_counter_ns()
                observed=workload(width,height,complexity)
                timings.append(time.perf_counter_ns()-start)
                if golden != observed:
                    raise RuntimeError("cpu_fixture_drift")
            timings.sort()
            cases.append({"width":width,"height":height,"passes":complexity,"seed":SEED,"frame":0,
                "format":"r8-technical-luma","digest":"sha256:"+hashlib.sha256(golden).hexdigest(),
                "coldNs":cold,"medianNs":statistics.median(timings),"p95Ns":timings[math.ceil(repeats*.95)-1],"samples":repeats})
    return cases


def classify(*, observed: bool, adapter: str | None, fallback: bool, qualified: bool) -> str:
    if not observed:
        return "unavailable"
    if fallback or any(tag in (adapter or "").lower() for tag in ("swiftshader","llvmpipe","softpipe","software","warp")):
        return "observed-software"
    if qualified and adapter:
        return "observed-qualified"
    return "observed-unknown-adapter"


def verify_rust(binary: str) -> list:
    """Compare every native output byte with the independent Python image."""
    reports = []
    for width, height in SIZES:
        for complexity in (1, 2):
            operation = "blur-x" if complexity == 1 else "blur"
            command = [binary, "raster-v1", operation, str(width), str(height), str(SEED)]
            result = subprocess.run(command, capture_output=True, check=True, timeout=8)
            received = json.loads(result.stdout)
            expected = workload(width, height, complexity)
            names = ["blur-x", "blur-y"][:complexity]
            passes = received["passes"]
            if received["version"] != 1 or [entry["id"] for entry in passes] != names:
                raise ValueError("rust_raster_receipt")
            for index, entry in enumerate(passes, 1):
                if bytes(entry["values"]) != workload(width, height, index):
                    raise ValueError("rust_raster_pass_differs")
            reports.append({
                "width": width, "height": height, "passes": complexity,
                "matched": len(expected), "digest": "sha256:" + hashlib.sha256(expected).hexdigest(),
            })
    return reports



def feedback_reference(width: int, height: int) -> tuple[bytes, bytes]:
    """CPU history oracle independent of shader dispatch or GPU allocation."""
    if (width, height) not in SIZES:
        raise ValueError("unapproved_benchmark_workload")
    source = [(31 * n + 7 * (n // width) + SEED) % 251 for n in range(width * height)]
    history = [(19 * n + 3 * SEED) % 239 for n in range(width * height)]
    first = bytes((new + 3 * old) // 4 for new, old in zip(source, history, strict=True))
    again = bytes((new + 3 * old) // 4 for new, old in zip(source, first, strict=True))
    return first, again


def verify_rust_feedback(binary: str) -> list:
    """Check both feedback stages and record hashes of their little-endian u32 readbacks."""
    reports = []
    for width, height in SIZES:
        result = subprocess.run(
            [binary, "raster-v1", "feedback", str(width), str(height), str(SEED)],
            capture_output=True, check=True, timeout=8,
        )
        received = json.loads(result.stdout)
        expected = feedback_reference(width, height)
        names = ("feedback", "feedback-repeat")
        if received["version"] != 1 or [entry["id"] for entry in received["passes"]] != list(names):
            raise ValueError("rust_feedback_receipt")
        passes = []
        for name, reference, entry in zip(names, expected, received["passes"], strict=True):
            if bytes(entry["values"]) != reference:
                raise ValueError("rust_feedback_pass_differs")
            words = b"".join(word.to_bytes(4, "little") for word in reference)
            passes.append({"id": name, "samples": len(reference),
                           "digest": "sha256:" + hashlib.sha256(words).hexdigest()})
        reports.append({"width": width, "height": height, "passes": passes})
    return reports


def main() -> None:
    parser=argparse.ArgumentParser()
    parser.add_argument("--repeats",type=int,default=REPEATS)
    parser.add_argument("--rust-binary", help="Path to the locally built creative-core fixture executable")
    args=parser.parse_args()
    print(json.dumps({"version":1,"evidenceClass":"synthetic","cpu":matrix(args.repeats),
        "rustParity": verify_rust(args.rust_binary) if args.rust_binary else None,
        "rustFeedbackParity": verify_rust_feedback(args.rust_binary) if args.rust_binary else None,
        "peakRssKiB":resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        "nativeGpu":"unavailable-unqualified","browserEvidence":"use-checked-in-browser-lab","deviceMemory":None},indent=2))


if __name__=="__main__":
    main()
