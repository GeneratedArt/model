#!/usr/bin/env bash
# Run the standalone Rust lane and require at least one test.
set -euo pipefail
if (( $# > 1 )); then
  exit 2
fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
manifest="${1:-"$root/../../rust/inference-supervisor/Cargo.toml"}"
tests="$(cargo test --locked --offline --manifest-path "$manifest" -- --list)"
if ! grep -q ': test$' <<< "$tests"; then
  printf '%s\n' 'No Rust tests discovered' >&2
  exit 1
fi
cargo test --locked --offline --manifest-path "$manifest"
