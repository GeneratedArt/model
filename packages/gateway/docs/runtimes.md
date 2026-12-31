# Local runtimes

No runtime is required or preferred. The gateway needs one adapter per server, and `LoopbackAdapter` covers all five because each documents an OpenAI-style chat endpoint.

**Status: documentation review only.** No runtime was installed and no model was run. The adapter is tested against a scripted loopback server. Read on 2026-12-24 at the upstream commits below. Behaviour must be confirmed on real hardware under #12.

| Runtime      | Commit read | Chat | Exact prompt count                          | Embeddings       | Rerank       |
| ------------ | ----------- | ---- | ------------------------------------------- | ---------------- | ------------ |
| llama.cpp    | `3eb48dc7`  | yes  | `/v1/chat/completions/input_tokens`         | `/v1/embeddings` | `/v1/rerank` |
| vLLM         | `3f73d282`  | yes  | `/tokenize` accepts chat messages and tools | `/v1/embeddings` | `/v1/rerank` |
| Ollama       | `e26e8ad7`  | yes  | none found                                  | `/v1/embeddings` | none found   |
| MLX-LM       | `bd0c171d`  | yes  | none found                                  | none found       | none found   |
| Transformers | `00e4be20`  | yes  | none found                                  | none found       | none found   |

Where no exact count exists, the gateway uses a byte-based upper bound. It is safe but refuses English prompts at roughly a quarter of the real context.

## What to settle before enabling one

- **Ollama can relay to its cloud.** A signed-in local server runs cloud models through the same loopback address. Set `OLLAMA_NO_CLOUD=1` or `disable_ollama_cloud`. The adapter also refuses names ending in `cloud`, but a name check is not proof.
- **Ollama's context is a server setting.** Its FAQ gives 4096 tokens as the default, and another page says the default depends on VRAM. Register the configured value, never the model's maximum.
- **MLX-LM and Transformers can download models.** MLX-LM fetches a repository that is not in the local cache. Start servers from already approved local files, with outbound access blocked by the host.
- **The reported model name must match.** The adapter refuses an answer whose `model` field is missing or differs from `runtimeName`. Whether each runtime echoes the requested name has not been checked, so set `runtimeName` to what the server reports.
- **MLX-LM** says its server has only basic security checks and is not recommended for production.
- **vLLM's `--api-key` does not protect every endpoint.** Its own documentation says not to rely on it.
- **Every server here is reachable by any local process.** Binding to loopback is not authentication.

These are why `LoopbackAdapter` requires `attestedLocal: true`. The gateway can verify that an address is loopback. It cannot verify what the process behind it does.

## Supervised native route

A host configuring a supervised native adapter supplies `GatewayOptions.localTrust`. The gateway passes only adapter and model identity, checks the host verifier before adapter token counting and checks again immediately before inference. A missing weight digest or a revoked verification refuses dispatch. The existing scripted transports continue to work with the legacy configuration. #185 supplies process and artifact verification before an observed native runtime can be qualified.

Non-synthetic local gateway calls require a host verifier even when the adapter advertises loopback or in-process hosting. The scripted HTTP test suite supplies an injected verifier solely to exercise transport behavior. The [studio fixture](../../../apps/local-studio/README.md) demonstrates the native contract with a private Linux child and repository-authored output.

Speech integration uses the additive `readReviewedSpeech` boundary. The local consent broker binds a v1 handle to the current project, principal, purpose and classification. It releases artist-reviewed text at a specific revision. The boundary rechecks authorization after the read and discards late or cancelled results. Existing text requests continue to accept plain strings and reject audio payloads. Audio capture and transcription remain with their respective owners.
