{
  description = "Rejoinder — a free, serverless two-player word game";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { self, nixpkgs, rust-overlay }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f (import nixpkgs {
            inherit system;
            overlays = [ (import rust-overlay) ];
            config.allowUnfreePredicate = pkg: (nixpkgs.lib.getName pkg) == "google-chrome";
          })
        );
      toolchainOf =
        pkgs:
        pkgs.rust-bin.stable."1.99.1".default.override {
          extensions = [ "clippy" "rustfmt" "rust-src" "rust-analyzer" ];
          targets = [ "wasm32-unknown-unknown" ];
        };
    in
    {
      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            (toolchainOf pkgs)
            wasm-bindgen-cli # must equal the wasm-bindgen crate version the engine pins
            binaryen
            nodejs_24
            pnpm
            just
            nak
            nostr-rs-relay # local relay for development (strfry fails to build on this pin)
            ntfy-sh # local ntfy for development
            google-chrome # FCM push in drive runs (Chromium builds have no push service)
            wrangler # official push/mailbox Cloudflare Worker
            typescript # tsc for worker type-checking without npm dependencies
          ];
          PLAYWRIGHT_BROWSERS_PATH = "${pkgs.playwright-driver.browsers}";
          PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
          WRANGLER_SEND_METRICS = "false";
        };
      });

      formatter = forAll (pkgs: pkgs.nixfmt-tree);
    };
}
