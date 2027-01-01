#!/usr/bin/env bash
# Local stack for `just dev`: 3 nostr-rs-relay (the ≥2-OK publish rule needs ≥2), ntfy with Web Push (the one push
# registration, DESIGN §5), and Vite. State lives in app/.dev (gitignored); Ctrl-C stops everything.
set -euo pipefail
cd "$(dirname "$0")/.."
D=$PWD/.dev
mkdir -p "$D"
pnpm install --frozen-lockfile --silent
trap 'trap - EXIT INT TERM; kill 0' EXIT INT TERM

for i in 1 2 3; do
  mkdir -p "$D/relay$i"
  cat > "$D/relay$i/config.toml" <<EOF
[info]
relay_url = "ws://localhost:777$i/"
name = "dev relay $i"
[database]
data_directory = "$D/relay$i"
[network]
address = "127.0.0.1"
port = 777$i
[options]
reject_future_seconds = 300
EOF
  nostr-rs-relay -c "$D/relay$i/config.toml" > "$D/relay$i/log" 2>&1 &
done

for i in 1; do
  mkdir -p "$D/ntfy$i"
  # ntfy accepts at most 10 push endpoints per client IP and every drive profile adds one: start clean.
  rm -f "$D/ntfy$i/webpush.db"*
  [ -s "$D/ntfy$i/vapid" ] || ntfy webpush keys 2>/dev/null | grep -E '^web-push-(public|private)-key' > "$D/ntfy$i/vapid"
  pub=$(sed -n 's/^web-push-public-key: //p' "$D/ntfy$i/vapid")
  priv=$(sed -n 's/^web-push-private-key: //p' "$D/ntfy$i/vapid")
  : > "$D/ntfy$i/server.yml"
  ntfy serve --config "$D/ntfy$i/server.yml" --listen-http 127.0.0.1:809$i --base-url http://localhost:809$i \
    --cache-file "$D/ntfy$i/cache.db" --web-push-file "$D/ntfy$i/webpush.db" \
    --web-push-public-key "$pub" --web-push-private-key "$priv" --web-push-email-address dev@localhost \
    --visitor-request-limit-exempt-hosts 127.0.0.1 --visitor-topic-creation-limit-burst 0 --log-level "${NTFY_LOG:-info}" \
    > "$D/ntfy$i/log" 2>&1 &
  declare "VAPID$i=$pub"
done

# The referee crate may be mid-change in another area: fall back to the newest build made here.
export VITE_REFEREE=$(scripts/referee.sh "$D" 2>/dev/null || echo "/e/$(ls -t "$D/e" | head -1)/referee.wasm")
# What the build plays, by content hash (scripts/lexicon.mjs: the word graph, the small lists, the leave table, the
# puzzle packs), the files not in data/d yet served from $D/d/.
LEXICON=$(node scripts/lexicon.mjs "$D") || echo "dev: no lexicon or leave table: bot games and the puzzle unavailable" >&2
export VITE_LEXICON=$LEXICON
# Each local relay counts as its own operator for the publish success rule.
export VITE_RELAYS="ws://localhost:7771|dev1|nostr-rs-relay,ws://localhost:7772|dev2|nostr-rs-relay,ws://localhost:7773|dev3|nostr-rs-relay"
export VITE_NTFY="http://localhost:8091|$VAPID1"
pnpm exec vite --host 127.0.0.1 --port 5173 --strictPort "$@"
