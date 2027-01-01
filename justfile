wolges_rev := "a9651678db7d2713daebf5cd6acd66ead9099877"

default:
    @just --list

vendor:
    if [ -d vendor/wolges ]; then test -f vendor/wolges.applied-rev || { echo "vendor/wolges has no record of its last vendor: remove it"; exit 1; }; git -C vendor/wolges add -AN; GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C vendor/wolges diff --abbrev=7 --no-color --no-ext-diff --no-renames --diff-algorithm=myers --src-prefix=a/ --dst-prefix=b/ "$(cat vendor/wolges.applied-rev)" | cmp -s - vendor/wolges.applied || { echo "vendor/wolges has edits since the last just vendor: export your own with just patch, or remove vendor/wolges"; exit 1; }; fi
    test -d vendor/wolges || git clone -q https://github.com/andy-k/wolges vendor/wolges
    git -C vendor/wolges cat-file -e {{wolges_rev}}^{commit} 2>/dev/null || git -C vendor/wolges fetch -q
    git -C vendor/wolges checkout -q -f {{wolges_rev}}
    git -C vendor/wolges reset -q --hard
    git -C vendor/wolges clean -qfd
    : > vendor/wolges.applied
    echo {{wolges_rev}} > vendor/wolges.applied-rev
    test ! -s patches/wolges.diff || git -C vendor/wolges apply ../../patches/wolges.diff
    cp patches/wolges.diff vendor/wolges.applied

patch:
    git -C vendor/wolges add -AN
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C vendor/wolges diff --abbrev=7 --no-color --no-ext-diff --no-renames --diff-algorithm=myers --src-prefix=a/ --dst-prefix=b/ {{wolges_rev}} > patches/wolges.diff
    cp patches/wolges.diff vendor/wolges.applied
    echo {{wolges_rev}} > vendor/wolges.applied-rev

vendor-check:
    test "$(git -C vendor/wolges rev-parse HEAD)" = "{{wolges_rev}}" || { echo "vendor/wolges isn't at the pin: just vendor"; exit 1; }
    git -C vendor/wolges add -AN
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C vendor/wolges diff --abbrev=7 --no-color --no-ext-diff --no-renames --diff-algorithm=myers --src-prefix=a/ --dst-prefix=b/ {{wolges_rev}} | cmp -s - patches/wolges.diff || { echo "vendor/wolges isn't the pin plus patches/wolges.diff: just vendor (or just patch)"; exit 1; }

engine-wasm: vendor-check
    cargo rustc -q --locked -p engine --lib --release --target wasm32-unknown-unknown --crate-type cdylib
    wasm-bindgen --target web --out-dir app/src/wasm-pkg target/wasm32-unknown-unknown/release/engine.wasm
    wasm-opt -O3 app/src/wasm-pkg/engine_bg.wasm -o app/src/wasm-pkg/engine_bg.wasm

dev:
    app/scripts/dev.sh

build: engine-wasm
    app/scripts/build.sh

official:
    VITE_OFFICIAL_HOST=rejoinder.0bit.dev VITE_SOURCE_URL=https://github.com/rejoinder/rejoinder VITE_NTFY='https://push.rejoinder.0bit.dev|BA-5JxHJVAQeQ5tz8fELU0e4Kq-PNrUhMMN90vd5JQ-HvzWK-bL9G3pn0ABrfktgO2ts_RvA8V1Hay0yqSkpAbY|worker' just build

deploy:
    app/scripts/deploy.sh
