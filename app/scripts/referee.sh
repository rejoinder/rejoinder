#!/usr/bin/env bash
# Builds the current referee wasm with the referee's own recipe (crates/referee/build-wasm.sh: --locked, sized as it
# pins) into <dir>/e/<sha256>/referee.wasm and prints its URL path, which the app is built against (VITE_REFEREE) and
# loads by that hash. Pinning a build for good (data/e/<hash>/) is the referee's.
set -euo pipefail
cd "$(dirname "$0")/../.."
out=$1
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
crates/referee/build-wasm.sh "$tmp/referee.wasm" >&2
hash=$(sha256sum "$tmp/referee.wasm" | cut -d' ' -f1)
mkdir -p "$out/e/$hash"
cp "$tmp/referee.wasm" "$out/e/$hash/referee.wasm"
echo "/e/$hash/referee.wasm"
