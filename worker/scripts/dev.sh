#!/usr/bin/env bash
# Local Worker dev server: ensures referee.wasm and gitignored .dev.vars exist, then runs `wrangler dev --local`.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .build/referee.wasm ] || bash scripts/build.sh
if [ ! -f .dev.vars ]; then
  node scripts/vapid.mjs --out .dev.vars >/dev/null
  ipkey=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")
  cat >> .dev.vars <<EOF
IP_TAG_KEY=$ipkey
ORIGINS=http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:5175,http://localhost:5175,https://rejoinder.0bit.dev
EOF
  chmod 600 .dev.vars
  echo "created gitignored worker/.dev.vars (run \`node scripts/mock-push.mjs\` and set DEV_PUSH=http://127.0.0.1:18788 to inspect pushes locally)" >&2
fi
port=8787
has_persist=0
prev=""
for a in "$@"; do
  case "$prev" in --port|-p) port=$a; prev="" ;; *) case "$a" in --port=*) port=${a#--port=} ;; --port|-p) prev=$a ;; --persist-to|--persist-to=*) has_persist=1 ;; esac ;; esac
done
pub=$(node -e "const fs=require('node:fs'),m=fs.readFileSync('.dev.vars','utf8').match(/^VAPID_KEY=(.+)$/m);if(m){const j=JSON.parse(m[1]);console.log(Buffer.concat([Buffer.from([4]),Buffer.from(j.x,'base64url'),Buffer.from(j.y,'base64url')]).toString('base64url'));}")
[ -n "$pub" ] && echo "VITE_NTFY=http://127.0.0.1:${port}|${pub}|worker" >&2
if [ "$has_persist" = 0 ]; then exec wrangler dev --local --persist-to ".wrangler/state-${port}" "$@"; fi
exec wrangler dev --local "$@"
