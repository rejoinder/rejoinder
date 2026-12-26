#!/usr/bin/env bash
# Builds the current referee wasm into worker/.build/referee.wasm via crates/referee/build-wasm.sh so workerd can
# bundle it as a CompiledWasm module (workerd compiles no wasm at runtime).
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -d vendor/wolges ] || { echo "vendor/wolges missing: run 'just vendor' first" >&2; exit 1; }
mkdir -p worker/.build
crates/referee/build-wasm.sh "$PWD/worker/.build/referee.wasm"
