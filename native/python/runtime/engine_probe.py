"""Report package metadata only. This command never imports an inference engine."""

from importlib.metadata import PackageNotFoundError, version
import json
import platform

ENGINES = {
    "mlx": "mlx",
    "pytorch": "torch",
    "onnx": "onnxruntime",
    "llama_cpp": "llama-cpp-python",
}


def main() -> None:
    report = {}
    for engine, distribution in ENGINES.items():
        try:
            installed = version(distribution)
        except PackageNotFoundError:
            installed = None
        report[engine] = {"version": installed, "qualification": "not_run"}
    print(json.dumps({"python": platform.python_version(), "engines": report}, sort_keys=True))


if __name__ == "__main__":
    main()
