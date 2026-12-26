# Rejoinder

A free, open-source two-player word game PWA. Play friends by invite link or QR code with end-to-end encrypted moves over Nostr relays, play calibrated offline bots (Levels 1–8), review finished games with static equity and draw-luck accounting, or solve the daily 5-turn duplicate puzzle. No account, no ads, no paywall.

Play online at **https://rejoinder.0bit.dev**.

## Architecture

- `crates/rules` — `no_std` consensus ruleset, board layout, DAWG word lookup, move validation, scoring, and state machine.
- `crates/referee` — `no_std`, panic-free protocol referee compiled to a glue-free WebAssembly module (BIP-340 Schnorr, NIP-44 v2 encryption, deterministic dealing, correspondence clocks, adjudication). Each protocol version's module stays pinned by SHA-256 under `data/e/`.
- `crates/engine` — Move generator, calibrated bot ladder, daily puzzle generator, static review, and pinned integer-only draw-luck accounting (`data/e/`), built on a patched [wolges](https://github.com/andy-k/wolges) (`patches/wolges.diff`).
- `app/` — SolidJS + TypeScript Progressive Web App (offline-first service worker, IndexedDB, passkey & 6-word recovery phrase, Web Push, friend chat).
- `worker/` — Optional Cloudflare Worker providing own-VAPID Web Push, Durable Object alarm timers, BIP-340-verified HTTP mailbox, short invite links, and Forget me. Static forks run without it using public Nostr relays and any ntfy server.
- `data/` — Content-addressed word graph, leave table, familiarity tiers, daily puzzle packs, pinned wasm modules, and third-party notices.

## Building

Requires [Nix](https://nixos.org/) with flakes enabled (or Rust 1.99+, `wasm-bindgen-cli`, `binaryen`, Node 24, `pnpm`, and `just`):

```sh
nix develop
just vendor
just build
```

The static site is written to `app/dist/` and can be deployed to any static host. For a local development stack (3 local Nostr relays, local ntfy, Vite):

```sh
just dev
```

## Licence

Rejoinder is free software licensed under the **GNU Affero General Public License v3.0 or later** ([`LICENSE`](LICENSE)). Third-party word list, font, and library licences are collected in `data/lexicon/NOTICES.txt` and generated into `/NOTICES.txt` at build time.
