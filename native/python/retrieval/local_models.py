"""Local ONNX CPU adapters. Imports and model loading happen only inside the approved worker."""

import hashlib
import json
import math
import sys
from itertools import islice
from pathlib import Path

MiB = 1024 * 1024
MAX_FILES = 32_000
MAX_BUNDLE = 2 * 1024 * MiB


def bounded_bytes(path, limit, expected):
    with path.open("rb") as stream:
        contents = stream.read(limit + 1)
    if not contents or len(contents) > limit or hashlib.sha256(contents).hexdigest() != expected:
        raise ValueError("artifact_identity_mismatch")
    return contents


def runtime_fingerprint(root):
    """Hash the explicitly approved package bundle without importing any package."""
    manifest = hashlib.sha256()
    files = 0
    total = 0
    entries = list(islice(root.rglob("*"), 2 * MAX_FILES + 1))
    if len(entries) > 2 * MAX_FILES:
        raise ValueError("runtime_bundle_limit")
    for path in sorted(entries):
        if path.is_symlink():
            raise ValueError("symbolic_package_path")
        if path.is_dir():
            continue
        if not path.is_file() or files >= MAX_FILES:
            raise ValueError("runtime_bundle_limit")
        files += 1
        item = hashlib.sha256()
        with path.open("rb") as handle:
            while block := handle.read(MiB):
                total += len(block)
                if total > MAX_BUNDLE:
                    raise ValueError("runtime_bundle_limit")
                item.update(block)
        name = path.relative_to(root).as_posix()
        manifest.update(json.dumps([name, item.hexdigest()], ensure_ascii=True, separators=(",", ":")).encode())
        manifest.update(b"\n")
    if files == 0:
        raise ValueError("runtime_bundle_missing")
    return manifest.hexdigest()


class OnnxTask:
    """One closed tokenizer, CPU session and declared output interpretation."""

    def __init__(self, path, spec, role):
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer

        model = bounded_bytes(path.with_suffix(".onnx"), 512 * MiB, spec["graphDigest"])
        tokenizer = bounded_bytes(path.with_suffix(".json"), 16 * MiB, spec["tokenizerDigest"])
        self._np = np
        self._tokenizer = Tokenizer.from_str(tokenizer.decode("utf-8", errors="strict"))
        self._tokenizer.enable_truncation(max_length=spec["maxTokens"], strategy="longest_first")
        ort.disable_telemetry_events()
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        # Passing bytes prevents a model directory from resolving extra weight files.
        self._session = ort.InferenceSession(
            model, sess_options=options, providers=["CPUExecutionProvider"]
        )
        self._session.disable_fallback()
        if self._session.get_providers() != ["CPUExecutionProvider"]:
            raise ValueError("runtime_provider_mismatch")
        inputs = {item.name: item for item in self._session.get_inputs()}
        if not {"input_ids", "attention_mask"} <= inputs.keys() <= {
            "input_ids", "attention_mask", "token_type_ids"
        } or any(item.type != "tensor(int64)" or len(item.shape) != 2 for item in inputs.values()):
            raise ValueError("unsupported_onnx_input")
        outputs = {item.name: item for item in self._session.get_outputs()}
        output = spec["output"]
        if output not in outputs or outputs[output].type != "tensor(float)":
            raise ValueError("unsupported_onnx_output")
        self._output = output
        self._inputs = inputs.keys()
        self._role = role
        self._spec = spec
        self.calls = 0

    def __call__(self, query, passage=None):
        np = self._np
        tokens = self._tokenizer.encode(query, passage)
        ids = tokens.ids
        if not ids or len(ids) > self._spec["maxTokens"]:
            raise ValueError("tokenizer_context_unavailable")
        values = {
            "input_ids": ids,
            "attention_mask": tokens.attention_mask,
            "token_type_ids": tokens.type_ids,
        }
        inputs = {name: np.array([values[name]], dtype=np.int64) for name in self._inputs}
        (output,) = self._session.run([self._output], inputs)
        if self._role == "rank":
            if output.shape not in {(1,), (1, 1)}:
                raise ValueError("unsupported_rank_shape")
            value = float(output.item())
            if not math.isfinite(value):
                raise ValueError("nonfinite_rank")
        else:
            dimensions = self._spec["dimensions"]
            if self._spec["pooling"] == "mean":
                if output.shape != (1, len(ids), dimensions):
                    raise ValueError("unsupported_token_embedding_shape")
                mask = inputs["attention_mask"][0].astype(np.bool_)
                if not mask.any():
                    raise ValueError("empty_token_embedding")
                output = output[0, mask].mean(axis=0, keepdims=True)
            if output.shape != (1, dimensions) or not np.isfinite(output).all():
                raise ValueError("invalid_sentence_embedding")
            value = output[0].tolist()
        self.calls += 1
        return value


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "--fingerprint-runtime":
        raise SystemExit(2)
    try:
        print(runtime_fingerprint(Path(sys.argv[2]).resolve(strict=True)))
    except (OSError, ValueError):
        print("runtime_bundle_unavailable", file=sys.stderr)
        raise SystemExit(2) from None
