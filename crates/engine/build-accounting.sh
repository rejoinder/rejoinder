#!/usr/bin/env bash
# Builds the accounting module (DESIGN §6b: crates/engine's `accounting`, glue-free, pinned by hash with a leave table)
# into $1 (default target/accounting/accounting.wasm) and prints its SHA-256 and size. --locked: the hash follows from
# the committed Cargo.lock and the toolchain (flake.nix's); paths are remapped so it doesn't depend on where the
# checkout, cargo's registry or the toolchain are. getrandom's backend "unsupported": no wasm-bindgen imports (nothing
# here draws OS randomness). No wasm-opt: -O3 shrinks it 5% gzipped and speeds no op.
set -euo pipefail
case "${1:-}" in
  "") out= ;;
  /*) out=$1 ;;
  *) out=$PWD/$1 ;;
esac
cd "$(dirname "$0")/../.."
out=${out:-$PWD/target/accounting/accounting.wasm}
home=${CARGO_HOME:-$HOME/.cargo}
sysroot=$(rustc --print sysroot)
# std's own paths as a toolchain without rust-src writes them (/rustc/<commit>/library/…): the later, more specific
# remap wins, so the hash doesn't depend on whether rust-src is installed
commit=$(rustc -vV | sed -n "s/^commit-hash: //p")
RUSTFLAGS="--remap-path-prefix=$PWD=/src --remap-path-prefix=$home=/cargo --remap-path-prefix=$sysroot=/sysroot \
--remap-path-prefix=$sysroot/lib/rustlib/src/rust=/rustc/$commit --cfg getrandom_backend=\"unsupported\"" cargo rustc -q --locked -p engine --lib \
  --release --target wasm32-unknown-unknown --no-default-features --features abi --crate-type cdylib \
  --target-dir target/accounting
mkdir -p "$(dirname "$out")"
cp target/accounting/wasm32-unknown-unknown/release/engine.wasm "$out"
sha256sum "$out"
echo "$(wc -c < "$out") bytes, $(gzip -9cn "$out" | wc -c) gzipped"
