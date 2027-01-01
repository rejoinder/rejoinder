#!/usr/bin/env bash
# `just deploy`: app/dist (`just official`, committed) onto the official site, each thing once what it needs is
# everywhere: both builds' files, then this build's page, then its worker. (In one step visitors and players get a
# blank app while it rolls out; with page and worker together a player with the app open can stay on the old page.)
# To roll back: to a first step's deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
L=https://rejoinder.0bit.dev
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "CLOUDFLARE_API_TOKEN isn't set" >&2; exit 1; }
grep -q 'push.rejoinder.0bit.dev' dist/sw.js && grep -q 'rejoinder.0bit.dev' dist/index.html && grep -q 'github.com/rejoinder/rejoinder' dist/sw.js \
  || { echo "app/dist isn't the official build: just official" >&2; exit 1; }
! grep -rqE '[0-9]{8}\.[0-9]{4}-([0-9a-z]+-dirty|nogit)' dist/assets dist/sw.js || { echo "app/dist was built from uncommitted changes" >&2; exit 1; }
head=$(git rev-parse --short HEAD)
grep -qE "[0-9]{8}\.[0-9]{4}-${head}[^0-9a-z-]" dist/sw.js || { echo "app/dist isn't built from HEAD ($head): just official" >&2; exit 1; }
S=$(mktemp -d); trap 'rm -rf "$S"' EXIT
cp -a dist/. "$S"/
curl -fsS "$L/" -o "$S/index.html"
curl -fsS "$L/sw.js" -o "$S/sw.js"
for a in $(grep -ohE 'assets/[A-Za-z0-9_.-]+\.[a-z0-9]+' "$S/index.html" "$S/sw.js" | sort -u); do
  [ -e "$S/$a" ] || curl -fsS -H "Origin: $L" "$L/$a" -o "$S/$a"
done
id=$(date -u +%Y%m%d%H%M%S)
# Deploys $S, then waits until every answer has come from it for a minute.
put() {
  echo "$id-$1" > "$S/deployed.txt"
  wrangler pages deploy "$S" --project-name rejoinder --branch main --commit-dirty=true
  local end=$((SECONDS + 600))
  for ((n = 0; n < 30; n++)); do
    [ "$(curl -fs -H 'Cache-Control: no-cache' "$L/deployed.txt" || true)" = "$id-$1" ] || n=-1
    [ "$SECONDS" -lt "$end" ] || { echo "step $1 did not settle within 10 minutes" >&2; exit 1; }
    sleep 2
  done
}
put 1
# (The edge keeps a copy of a file per Origin header, for a year: Chrome's and Safari's pages send one, Firefox and
# the workers none. A file asked for before it was there would be the app's page.)
bad=
for f in dist/assets/*; do
  a=${f#dist/}
  for o in "Origin: $L" 'Origin:'; do
    curl -fsS -H "$o" "$L/$a" | cmp -s - "$f" || { echo "wrong at the edge: $a ($o)" >&2; bad=1; }
  done
done
[ -z "$bad" ] || { echo "Cloudflare › Caching › Configuration › Purge Everything, then again (a purge by URL leaves the Origin copies)" >&2; exit 1; }
cp dist/index.html "$S"/; put 2
cp dist/sw.js "$S"/; put 3
