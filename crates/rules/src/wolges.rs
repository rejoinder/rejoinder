//! What only std users need (the engine, the tool crates): a ruleset as a wolges GameConfig, moves to and from wolges plays, and
//! building a word graph from a word list.
extern crate std;
use crate::lexicon::Lexicon;
use crate::ruleset::{EndRule, ExchangeRule, Rules};
use crate::{Error, Move, Result, TileSet};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wolges::{alphabet, bites, board_layout, build, game_config, movegen};

impl Rules {
    /// The same game as a wolges preset, naming the tile and board files it reads (a preset file's paths are
    /// relative to it).
    pub fn wolges_preset(&self, tiles: &str, board: &str) -> String {
        let rs = self.ruleset();
        format!(
            "tiles {tiles}\nboard {board}\nrules {}\nrack-size {}\nplayers 2\nbingo-bonus {}\nzeros-to-end {}\n\
             passes-to-end 0\nzeros-can-end-empty-board yes\nchallenges-are-passes no\nexchanges-are-zeros yes\n\
             exchanges unlimited\nexchange-limit 1\nexchange-order {}\n",
            match rs.end {
                EndRule::LastDrawer => "last-drawer",
                EndRule::FinalRound => "final-round",
            },
            rs.rack_size,
            if rs.bingo_bonus == 0 { String::from("none") } else { format!("{}:{}", rs.rack_size, rs.bingo_bonus) },
            // no forced end after scoreless turns (the rules' claim is a player's choice; the turn cap ends a game)
            0,
            match rs.exchange {
                ExchangeRule::Standard => "draw-first",
                ExchangeRule::ReturnFirst => "return-first",
                ExchangeRule::ReturnFirstWithinBag => "return-first-within-bag",
            },
        )
    }

    /// The same game for wolges' movegen and GameState, built directly (wolges' preset reader would link every bundled
    /// alphabet and board into the engine's wasm, about 150 KB, and its score check another 11 KB: Rules::new checks
    /// everything wolges checks); `wolges_preset` is the same game as text, and `just leaves` checks the two agree
    /// (`plays`).
    pub fn game_config(&self) -> Result<game_config::GameConfig> {
        let rs = self.ruleset();
        let bonus = if rs.bingo_bonus == 0 { String::from("none") } else { format!("{}:{}", rs.rack_size, rs.bingo_bonus) };
        let config = game_config::GameConfig::Static(game_config::StaticGameConfig {
            game_rules: match rs.end {
                EndRule::LastDrawer => game_config::GameRules::LastTurns(game_config::LastTurns::LastDrawer),
                EndRule::FinalRound => game_config::GameRules::LastTurns(game_config::LastTurns::FinalRound),
            },
            alphabet: alphabet::Alphabet::new_static_from_text(&rs.tiles).map_err(|_| Error::BadRuleset)?,
            board_layout: board_layout::BoardLayout::new_static_from_text(&rs.board).map_err(|_| Error::BadRuleset)?,
            rack_size: rs.rack_size,
            num_played_bonus: game_config::parse_num_played_bonus(&bonus, rs.rack_size).map_err(|_| Error::BadRuleset)?,
            num_players: 2,
            num_passes_to_end: 0,
            challenges_are_passes: false,
            num_zeros_to_end: 0,
            zeros_can_end_empty_board: true,
            exchanges_are_zeros: true,
            exchanges_allowed_per_player: i16::MAX,
            exchange_tile_limit: 1,
            exchange_order: match rs.exchange {
                ExchangeRule::Standard => game_config::ExchangeOrder::DrawFirst,
                ExchangeRule::ReturnFirst => game_config::ExchangeOrder::ReturnFirst,
                ExchangeRule::ReturnFirstWithinBag => game_config::ExchangeOrder::ReturnFirstWithinBag,
            },
        });
        Ok(config)
    }

    /// Whether `other` (say, `wolges_preset` as wolges reads it) is `game_config`'s game: every rule, tile and square.
    pub fn plays(&self, other: &game_config::GameConfig) -> Result<bool> {
        Ok(same_game(&self.game_config()?, other))
    }
}

fn same_game(a: &game_config::GameConfig, b: &game_config::GameConfig) -> bool {
    use game_config::{GameRules, LastTurns};
    let rules = |g: &game_config::GameConfig| match g.game_rules() {
        GameRules::Classic => 0,
        GameRules::Jumbled => 1,
        GameRules::LastTurns(LastTurns::FinalRound) => 2,
        GameRules::LastTurns(LastTurns::LastDrawer) => 3,
    };
    let (x, y) = (a.alphabet(), b.alphabet());
    let tiles_alike = x.len() == y.len()
        && (0..x.len()).all(|t| {
            (x.of_board(t), x.of_board(t | 0x80), x.of_rack(t), x.freq(t), x.score(t), x.is_vowel(t))
                == (y.of_board(t), y.of_board(t | 0x80), y.of_rack(t), y.freq(t), y.score(t), y.is_vowel(t))
        });
    let (p, q) = (a.board_layout(), b.board_layout());
    let squares = |l: &board_layout::BoardLayout| -> Vec<(i8, i8)> {
        l.premiums().iter().map(|s| (s.word_multiplier, s.tile_multiplier)).collect()
    };
    let board_alike = (p.dim().rows, p.dim().cols, p.star_row(), p.star_col()) == (q.dim().rows, q.dim().cols, q.star_row(), q.star_col())
        && squares(p) == squares(q);
    let knobs = |g: &game_config::GameConfig| {
        (
            rules(g),
            g.rack_size(),
            g.num_players(),
            g.num_passes_to_end(),
            g.challenges_are_passes(),
            g.num_zeros_to_end(),
            g.zeros_can_end_empty_board(),
            g.exchanges_are_zeros(),
            g.exchanges_allowed_per_player(),
            g.exchange_tile_limit(),
            g.exchange_order() as u8,
            (0..=255).map(|n| g.num_played_bonus(n)).collect::<Vec<_>>(),
        )
    };
    tiles_alike && board_alike && knobs(a) == knobs(b)
}

impl Move {
    /// A wolges play; `exchanged` names an exchange's tiles, `score` is in points.
    pub fn to_play(&self, exchanged: &[u8], score: u32) -> movegen::Play {
        match self {
            Move::Pass => movegen::Play::Exchange { tiles: [][..].into() },
            Move::Exchange { .. } => movegen::Play::Exchange { tiles: exchanged.into() },
            Move::Place { down, row, col, tiles } => movegen::Play::Place {
                down: *down,
                lane: if *down { *col as i8 } else { *row as i8 },
                idx: if *down { *row as i8 } else { *col as i8 },
                word: tiles[..].into(),
                score: score as i32 * wolges::equity::SCALE,
            },
        }
    }

    pub fn from_play(play: &movegen::Play) -> Move {
        match play {
            movegen::Play::Exchange { tiles } if tiles.is_empty() => Move::Pass,
            movegen::Play::Exchange { tiles } => Move::Exchange { count: tiles.len() as u8 },
            movegen::Play::Place { down, lane, idx, word, .. } => {
                let (row, col) = if *down { (*idx, *lane) } else { (*lane, *idx) };
                Move::Place { down: *down, row: row as u8, col: col as u8, tiles: word.to_vec() }
            }
        }
    }
}

/// Builds the word graph (KWG with GADDAG, wolges layout: what movegen reads, byte-identical to buildlex) for a
/// canonical word list, refusing one not in canonical form.
pub fn build_kwg(tiles: &TileSet, word_list: &[u8]) -> Result<Vec<u8>> {
    let words = Lexicon::unpinned(word_list, tiles).words()?;
    let words: Vec<bites::Bites> = words.iter().map(|w| w[..].into()).collect();
    build::build(build::BuildContent::Gaddawg, build::BuildLayout::Wolges, build::BuildOrder::Sorted, &words)
        .map(|b| b.to_vec())
        .map_err(|_| Error::BadLexicon)
}

/// The word graph lexicons ship as (`LexiconForm::Dawg`): wolges' DAWG of the words, siblings in node-sharing order
/// (`buildlex kwg --graph dawg --reordered`), for a canonical word list.
pub fn build_dawg(tiles: &TileSet, word_list: &[u8]) -> Result<Vec<u8>> {
    let words = Lexicon::unpinned(word_list, tiles).words()?;
    let words: Vec<bites::Bites> = words.iter().map(|w| w[..].into()).collect();
    build::build(build::BuildContent::DawgOnly, build::BuildLayout::Wolges, build::BuildOrder::Reordered, &words)
        .map(|b| b.to_vec())
        .map_err(|_| Error::BadLexicon)
}
