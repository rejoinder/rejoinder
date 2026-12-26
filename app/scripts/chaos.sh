#!/usr/bin/env bash
# `just chaos`: the fault-injection proxy (research/tools/drive/fault.ts) in front of the `just dev` stack, and a second Vite on :5174
# whose relays and ntfy are the proxied ones. Needs `just dev` running (its relays, ntfy and VAPID keys).
# Then: just drive chaos --url http://localhost:5174 [--rounds N]
set -euo pipefail
cd "$(dirname "$0")/.."
D=$PWD/.dev
for i in 1; do [ -s "$D/ntfy$i/vapid" ] || { echo "run 'just dev' first" >&2; exit 1; }; done
trap 'kill 0' EXIT INT TERM
node ../research/tools/drive/fault.ts &
vapid() { sed -n 's/^web-push-public-key: //p' "$D/ntfy$1/vapid"; }
# The referee crate may be mid-change in another area: fall back to the newest build `just dev` made.
export VITE_REFEREE=$(scripts/referee.sh "$D" 2>/dev/null || echo "/e/$(ls -t "$D/e" | head -1)/referee.wasm")
# What the build plays, by content hash (scripts/lexicon.mjs: the word graph, the small lists, the leave table, the
# puzzle packs), the files not in data/d yet served from $D/d/.
LEXICON=$(node scripts/lexicon.mjs "$D") || echo "dev: no lexicon or leave table: bot games and the puzzle unavailable" >&2
export VITE_LEXICON=$LEXICON
export VITE_RELAYS="ws://localhost:7871|dev1|nostr-rs-relay,ws://localhost:7872|dev2|nostr-rs-relay,ws://localhost:7873|dev3|nostr-rs-relay"
export VITE_NTFY="http://localhost:8191|$(vapid 1)"
export VITE_CACHE_DIR=node_modules/.vite-chaos
pnpm exec vite --host 127.0.0.1 --port 5174 --strictPort "$@"
