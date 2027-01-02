"""Measure Linux namespace controls with a fixed, trusted canary. Never launch project code."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
from time import monotonic_ns

NAMESPACES = ("user", "mnt", "pid", "net", "ipc", "uts")

CANARY = r'''
import errno
import errno, json, os, resource, sys, time
from pathlib import Path

namespaces = json.loads(sys.argv[1])
isolated = all(os.readlink("/proc/self/ns/" + name) != old for name, old in namespaces.items())
if not isolated:
    raise SystemExit(4)

def refused(path, data, expected):
    try:
        with open(path, "wb", buffering=0) as stream:
            remaining = memoryview(data)
            while remaining:
                written = stream.write(remaining)
                if not written:
                    return False
                remaining = remaining[written:]
    except OSError as error:
        return error.errno == expected
    return False

status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines())
# The child holds the parent's captured stdout open. The host can only see EOF
# before its deadline if the namespace tears that process down at parent exit.
if os.fork() == 0:
    time.sleep(10)
    os._exit(0)
print(json.dumps({
    "separateNamespaces": isolated,
    "onlyLoopback": {p.split(":")[0].strip() for p in Path("/proc/net/dev").read_text().splitlines()[2:]} == {"lo"},
    "noRoutes": len(Path("/proc/net/route").read_text().splitlines()) == 1,
    "hostSentinelHidden": not Path(sys.argv[2]).exists(),
    "readonlyRoot": refused("/probe-write", b"x", errno.EROFS),
    "boundedScratch": refused("/scratch/probe", bytes(2 * 1024 * 1024), errno.ENOSPC),
    "unprivileged": os.getuid() == 65534 and int(status["CapEff"].strip(), 16) == 0,
    "noNewPrivileges": status["NoNewPrivs"].strip() == "1",
    "scrubbedEnvironment": "GART_PROBE_PARENT" not in os.environ,
    "addressSpaceLimit": resource.getrlimit(resource.RLIMIT_AS) == (128 * 1024**2,) * 2,
}, sort_keys=True))
'''

EXPECTED = (
    "separateNamespaces", "onlyLoopback", "noRoutes", "hostSentinelHidden", "readonlyRoot",
    "boundedScratch", "unprivileged", "noNewPrivileges", "scrubbedEnvironment", "addressSpaceLimit",
)


def inspect():
    report = {
        "schema": "generatedart.os-probe/v1",
        "evidenceClass": "observed",
        "scope": "trusted-namespace-canary",
        "qualification": "NOT_RUN",
        "cgroupPathWritable": False,
        "checks": {**dict.fromkeys(EXPECTED, None), "descendantPipeClosed": None},
        "status": "BLOCKED",
        "reason": "NAMESPACE_PROBE_NOT_STARTED",
    }
    # This proves only availability at the current cgroup. Never change host controller state.
    current, = (line.split("::", 1)[1] for line in Path("/proc/self/cgroup").read_text().splitlines()
                if line.startswith("0::"))
    cgroup = Path("/sys/fs/cgroup") / current.removeprefix("/")
    report["cgroupPathWritable"] = os.access(cgroup, os.W_OK) and os.access(cgroup / "cgroup.procs", os.W_OK)

    with tempfile.TemporaryDirectory(prefix="gart-os-canary-") as directory:
        sentinel = Path(directory) / "host-sentinel"
        sentinel.write_text("original sandbox sentinel", encoding="utf-8")
        namespaces = {name: os.readlink("/proc/self/ns/" + name) for name in NAMESPACES}
        libs = [arg for path in ("/lib", "/lib64") if Path(path).exists() for arg in ("--ro-bind", path, path)]
        argv = [
            "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent",
            "--new-session", "--uid", "65534", "--gid", "65534", "--cap-drop", "ALL",
            "--clearenv", "--ro-bind", "/usr", "/usr", *libs,
            "--proc", "/proc", "--dev", "/dev", "--size", "1048576", "--tmpfs", "/scratch",
            "--remount-ro", "/", "--chdir", "/",
            "--", "/usr/bin/prlimit", "--as=134217728:134217728", "--",
            "/usr/bin/python3", "-I", "-B", "-S", "-c", CANARY, json.dumps(namespaces), str(sentinel),
        ]
        start = monotonic_ns()
        try:
            run = subprocess.run(argv, env={"GART_PROBE_PARENT": "synthetic"}, stdin=subprocess.DEVNULL,
                                 capture_output=True, timeout=5, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return report
        if run.returncode != 0:
            report["reason"] = "NAMESPACE_PROBE_REFUSED"
            return report
        try:
            payload = json.loads(run.stdout)
            if set(payload) != set(EXPECTED) or any(type(value) is not bool for value in payload.values()):
                raise ValueError()
        except (TypeError, ValueError):
            report["reason"] = "PROBE_OUTPUT_INVALID"
            return report
        report.update(checks={**payload, "descendantPipeClosed": True},
                      canaryWallMs=(monotonic_ns() - start) // 1_000_000, status="OBSERVED" if all(payload.values()) else "BLOCKED",
                      reason=None if all(payload.values()) else "CANARY_CONTROL_MISSING")
    return report


if __name__ == "__main__":
    try:
        evidence = inspect()
    except (OSError, ValueError):
        print(json.dumps({"status": "BLOCKED", "qualification": "NOT_RUN", "reason": "HOST_METADATA_UNAVAILABLE"}))
        raise SystemExit(3)
    print(json.dumps(evidence, sort_keys=True))
    raise SystemExit(0 if evidence["status"] == "OBSERVED" else 3)
