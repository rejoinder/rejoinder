//! Rejoinder's game rules (DESIGN §2): a [`Ruleset`] as data with a canonical encoding and hash, the word list a game
//! validates against, moves, scoring and the game state machine (the last-drawer and final-round ends). Every parser faces untrusted
//! bytes and returns [`Error`]; nothing here panics on input. Tile codes are wolges': on a rack 0 is the blank and
//! 1..n the letters; on the board 0 is an empty square, t a letter and 0x80|t a blank standing for t.
#![no_std]
extern crate alloc;

pub mod codec;
mod game;
mod layout;
mod lexicon;
mod moves;
mod ruleset;
mod tiles;
mod transcript;
#[cfg(feature = "wolges")]
mod wolges;
#[cfg(feature = "wolges")]
pub use wolges::{build_dawg, build_kwg};

pub use game::{Ended, Game, Outcome, Played, TURN_CAP};
pub use layout::{Layout, MAX_DIM, Premium};
pub use lexicon::{Lexicon, word_list_hash};
pub use moves::{Analysis, Move, Word, analyze, preview};
pub use ruleset::{DrawRule, EndRule, ExchangeRule, LexiconForm, LexiconId, Rules, Ruleset, STANDARD_TILES, Validation};
pub use tiles::{Tile, TileSet};
pub use transcript::{Stop, Transcript, Turn};

/// Why the rules refused something. The discriminant is stable (callers may forward it as a status byte).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Error {
    /// Bytes or text don't parse, or aren't in canonical form.
    Malformed = 1,
    /// A ruleset field is out of range (board size, tile count, rack size…).
    BadRuleset = 2,
    /// The word list isn't the pinned one (its hash differs).
    BadLexicon = 3,
    /// It isn't this seat's turn, or the game is over.
    NotYourTurn = 4,
    /// A tile code that isn't in the tile set (or a blank placed undesignated).
    BadTile = 5,
    /// The placement is off the board, not in one line, has a gap, covers an occupied or punctured square, or isn't
    /// in canonical form (a single tile not in its preferred direction).
    BadPlacement = 6,
    /// The first play doesn't cover the start square, or a later play doesn't touch the tiles on the board.
    NotConnected = 7,
    /// A word formed isn't in the lexicon.
    InvalidWord = 8,
    /// The mover's rack doesn't hold these tiles, or more tiles appear than the tile set has.
    NotOnRack = 9,
    /// An exchange the exchange rule doesn't allow (bag too small, too many tiles, none).
    BadExchange = 10,
    /// The private part of a move (drawn or returned tiles) doesn't fit it.
    BadDraw = 11,
}

pub type Result<T> = core::result::Result<T, Error>;
