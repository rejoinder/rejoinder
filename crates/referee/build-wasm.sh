#!/usr/bin/env bash
# Builds the referee's wasm module (DESIGN §4) into $1 (default target/referee/referee.wasm) and prints its SHA-256
# and size. Extra cargo arguments follow. --locked: a pinned module's hash must follow from the committed Cargo.lock.
#   cpubits="32": RustCrypto's 64-bit limbs become emulated 128-bit multiplies on wasm32 (slower and bigger).
#   sha2 compact: one small SHA-256 compression loop instead of the unrolled one.
#   opt-level z for every crate (overriding the root release profile's 3), then wasm-opt -Oz without the names section.
set -euo pipefail
case "${1:-}" in
  "") out= ;;
  /*) out=$1 ;;
  *) out=$PWD/$1 ;;
esac
shift || true
cd "$(dirname "$0")/../.."
out=${out:-$PWD/target/referee/referee.wasm}
RUSTFLAGS='--cfg sha2_backend_soft="compact" --cfg cpubits="32"' cargo rustc -q --locked -p referee --release \
  --target wasm32-unknown-unknown --features abi "$@" --crate-type cdylib --target-dir target/referee \
  --config 'profile.release.opt-level="z"'
mkdir -p "$(dirname "$out")"
wasm-opt -Oz --strip-debug --strip-producers --strip-target-features target/referee/wasm32-unknown-unknown/release/referee.wasm -o "$out"
sha256sum "$out"
echo "$(wc -c < "$out") bytes, $(gzip -9cn "$out" | wc -c) gzipped"
