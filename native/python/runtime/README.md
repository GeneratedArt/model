# Python inference worker

The worker reads one native v1 request from stdin and writes bounded JSONL chunks followed by a typed result or error. It checks the fixed manifest and verifies artifact and tokenizer digests on the same bytes it loads. It rejects symlinked fixtures, excessive input or output, unsupported adapters and unknown fixture tasks. It checks cancellation and the monotonic deadline between chunks and exits after each request. The repository-authored CPU fixture is the default regression control.

```bash
python3 -B native/contracts/v1/check-python.py
python3 -I -B native/python/runtime/engine_probe.py
python3 -B native/python/runtime/benchmark.py --supervisor "$GART_FIXTURE_SUPERVISOR"
```

The engine probe reads distribution metadata without importing the engines. An installed package is only a prerequisite. MLX on Apple Silicon, PyTorch on supported CPU or CUDA, ONNX Runtime for a compatible ONNX graph, and llama.cpp for a compatible GGUF model may use the v1 worker boundary once approved. The adapter must supply version, license, model and tokenizer identity, device, memory budget and supported operations from verified local configuration. The loader must accept approved local artifacts only and operate under host-enforced offline restrictions. Only the separately approved Linux CPU GGUF profile is registered for neural inference.

The benchmark compares direct Python stdio with the Rust-supervised path. It records a first launch, three warmups and twenty measured exchanges per path. Every exchange starts a fresh worker. The warmups allow host caches to settle. Measurements include a tested output, process lifetime, time to the first wire chunk, peak process RSS and fixture token throughput. The benchmark separately verifies the private Linux network namespace, the address-space limit and process reap after cancellation and wall timeout. See the [studio runbook](../../../apps/local-studio/README.md).

## Host-authorized GGUF

The optional Linux CPU pilot uses the same v1 request frames. It refuses to
load a model unless the worker observes a separate network namespace and the kernel denies socket creation. The
approved distribution version and package file digest are checked before
importing the optional engine. A supervised check-only invocation verifies the GGUF without loading it. During generation the GGUF is verified again on the descriptor the
engine opens. Text-only raw prompting uses the engine's exact tokenizer before
generation and handles UTF-8 fragments across generated tokens. Runtime
package inventory alone records no model execution. See the [operator
runbook](../../../apps/local-studio/README.md) for private approval and
installation bindings.
