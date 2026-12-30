# Python fixture adapter

Issue #183. This standard-library fixture adapter verifies the artifact and tokenizer bytes, streams deterministic chunks on demand, and supports cancellation, deadline and context limits. The fixtures are repository-authored text. The adapter runs on CPU and reports synthetic provenance. The digest check is a fixture input check. Runtime isolation and host attestation belong to #185.

Run `python3 -B -m unittest discover -s native/python/runtime` from the checkout root. Integration with the #175 worker protocol, the #185 supervisor and the existing TypeScript gateway awaits those interfaces. Actual engine availability remains unverified. No engine modules or model weights are required for these checks.
