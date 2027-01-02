"""Read-only inventory of Linux graphics device endpoints. No driver is initialized."""

import hashlib
import json
from pathlib import Path
import platform
import re
import stat


def first_text(path: Path) -> str | None:
    try:
        with path.open(encoding="ascii") as file:
            value = file.read(160).strip()
    except (OSError, UnicodeError):
        return None
    return value if re.fullmatch(r"[a-zA-Z0-9._:+-]{1,128}", value) else None


def char_device(path: Path) -> bool:
    try:
        return stat.S_ISCHR(path.lstat().st_mode)
    except OSError:
        return False


def inventory(sysfs: Path, dev: Path) -> list:
    observed = []
    for node in sorted((dev / "dri").glob("renderD*")):
        if not re.fullmatch(r"renderD[0-9]{1,5}", node.name) or not char_device(node):
            continue
        parent = sysfs / "class" / "drm" / node.name / "device"
        vendor, product = first_text(parent / "vendor"), first_text(parent / "device")
        try:
            driver_link = (parent / "driver").resolve(strict=True)
            driver = driver_link.name
        except OSError:
            driver = None
        version = first_text(sysfs / "module" / driver / "version") if driver else None
        identity = {"node": node.name, "vendor": vendor, "product": product, "driver": driver,
                    "driverVersion": version}
        fingerprint_input = {**identity, "kernelRelease": platform.release()}
        observed.append({"type": "drm-render-node", **identity,
                         "digest": "sha256:" + hashlib.sha256(
                             json.dumps(fingerprint_input, sort_keys=True).encode()).hexdigest()})
    for node in sorted(dev.glob("nvidia[0-9]*")):
        if re.fullmatch(r"nvidia[0-9]{1,5}", node.name) and char_device(node):
            observed.append({"type": "nvidia-device-node", "node": node.name})
    if char_device(dev / "kfd"):
        observed.append({"type": "amd-compute-endpoint", "node": "kfd"})
    return observed


def main():
    system = platform.system()
    endpoints = inventory(Path("/sys"), Path("/dev")) if system == "Linux" else []
    print(json.dumps({
        "version": 1, "evidenceClass": "observed", "scope": "os-endpoint-inventory",
        "system": system, "endpoints": endpoints, "qualification": "not_run",
        "reason": "inventory_linux_only" if system != "Linux" else
            "requires_approved_runtime_and_supervisor" if endpoints else "os_graphics_endpoint_missing",
    }, sort_keys=True))


if __name__ == "__main__":
    main()
