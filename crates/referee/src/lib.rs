//! Rejoinder's referee (DESIGN §4): protocol messages and crypto on top of [`rules`] — BIP-340, NIP-44 v2, HKDF — the
//! deal, clocks and adjudication. This crate is one protocol version's module: the Offer's version fixes a game's
//! semantics for its whole life, so each version's wasm stays pinned by content hash and the shell runs every game on
//! its own version's module — a fix is a new version beside it, never a change to it, but for a fix that changes only
//! code paths no honest client reaches (a nondeterminism bug, a crash or hang on crafted input), shown by the diff,
//! with replays of recorded games as evidence (DESIGN §4; until `just replay` exists, refdrive's REC through
//! js/replay.ts: recorded on the pinned build, every reply byte-identical through the patched one), which may patch the
//! pinned module. The op table ([`ops`]) is the stable contract. Every parser here faces untrusted bytes and returns
//! [`Error`] instead of panicking; the wasm module (feature `abi`, see [`abi`]) is the only consumer that may trap.
#![no_std]
extern crate alloc;

pub mod b64;
pub mod clock;
pub mod codec;
pub mod deal;
pub mod event;
pub mod game;
pub mod hash;
pub mod keys;
pub mod nip44;
pub mod nostr;
pub mod ops;
pub mod secp;

#[cfg(all(feature = "abi", target_arch = "wasm32"))]
pub mod abi;

/// Every failure the referee reports. The discriminant is the status byte of an ABI reply, so values are fixed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Error {
    /// Bytes don't parse: short, overlong, trailing data, non-canonical encoding, bad UTF-8.
    Malformed = 1,
    /// A secp256k1 key is invalid, or the identity isn't this game's player.
    BadKey = 2,
    /// A BIP-340 signature or a Nostr event id doesn't verify.
    BadSignature = 3,
    /// NIP-44: MAC mismatch.
    BadMac = 4,
    /// Another protocol version's Offer or state (its own module reads it), or a NIP-44 version this module can't read.
    UnknownVersion = 5,
    /// NIP-44: payload or padding size outside the spec; a payload over its cap.
    BadLength = 6,
    /// The event isn't this game's (another game, another taker's), or a Turn on a branch the rules ended.
    OutOfOrder = 7,
    /// Well-formed and signed, but it breaks the protocol (out of turn, signed over an hour before what it answers, a
    /// bad attestation, a declaration that doesn't fit…).
    Illegal = 8,
    /// The rules refused a move: illegal placement, tiles not on the rack, a non-word.
    RulesReject = 9,
    /// Unknown op code.
    UnknownOp = 10,
    /// Something needed hasn't arrived: an event this one builds on, the game's word list.
    Missing = 11,
    /// A clock disagreement: this device's clock is over an hour behind the event a move answers (re-sample the clock
    /// offset), an incoming event is dated over 10 minutes ahead of it (retry later), or a signing op got now < 1 s.
    Clock = 14,
}

pub type Result<T> = core::result::Result<T, Error>;
