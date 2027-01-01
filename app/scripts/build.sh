#!/usr/bin/env bash
# `just build`: the static site in app/dist — the app shell plus every pinned artifact (data/e/<hash>/, data/d/<hash>/;
# DESIGN §4: every deploy serves all of them, so no running game ever loses its referee) byte for byte, clients
# unpacking a *.gz themselves by the name its pin or manifest gives (static hosts don't compress binary types).
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm install --frozen-lockfile --silent
pnpm exec tsc -p .
pnpm exec tsc -p tsconfig.sw.json
rm -rf .dev/build && mkdir -p .dev/build
# "-dirty" when the build's inputs differ from the commit (app, crates, data): its report then can't name its source.
dirty=$(git status --porcelain -- . ../crates ../data 2>/dev/null | head -1 || true)
export VITE_BUILD="$(date -u +%Y%m%d.%H%M)-$(git rev-parse --short HEAD 2>/dev/null || echo nogit)${dirty:+-dirty}"
# (Assigned before exported: `export X=$(cmd)` hides cmd's failure from set -e, and a build without its word lists or
# leave table must not happen.)
LEXICON=$(node scripts/lexicon.mjs "$PWD/.dev/build" --keep)
export VITE_LEXICON=$LEXICON
# The solo build (VITE_NETWORK=0, DESIGN §14 P0a) has no referee: no friend games.
if [ "${VITE_NETWORK:-1}" = 0 ]; then
  VITE_REFEREE= pnpm exec vite build --logLevel warn
  cp -r .dev/build/d dist/
else
  REF=$(scripts/referee.sh "$PWD/.dev/build")
  # The protocol → module manifest (app/src/protocols.json) takes every module pinned under data/e first.
  node --experimental-strip-types scripts/protocols.mjs ".dev/build$REF" >/dev/null
  VITE_REFEREE=$REF pnpm exec vite build --logLevel warn
  cp -r .dev/build/e .dev/build/d dist/
  ref=$(ls .dev/build/e)
  [ -e "../data/e/$ref" ] || echo "note: referee $ref is a fresh build, not pinned under data/e (games created with this build need it served forever)"
fi

# A referee module is loaded by the name the protocol manifest implies (referee.wasm): stored unpacked.
[ -d ../data/e ] && (cd ../data/e && find . -type f) | while read -r f; do
  mkdir -p "dist/e/$(dirname "$f")"
  case "$f" in */referee.wasm.gz) gzip -dc "../data/e/$f" > "dist/e/${f%.gz}" ;; *) cp "../data/e/$f" "dist/e/$f" ;; esac
done
[ -d ../data/d ] && cp -r ../data/d dist/
# Third-party notices (DESIGN §12): the crates linked into the wasm modules, the word lists', the npm packages'.
node scripts/notices.mjs dist/NOTICES.txt
# AGPL §13 (DESIGN §12): a release offers its source; About links it when VITE_SOURCE_URL is set.
[ -n "${VITE_SOURCE_URL:-}" ] || echo "note: VITE_SOURCE_URL unset: About offers no source link (set it for a release)"
touch dist/.nojekyll
du -sh dist
