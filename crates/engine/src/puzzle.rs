//! The daily puzzle (DESIGN §10): a 5-turn duplicate a day, static. Each turn shows a rack on a board; the player's
//! score is a percentage of the turn's top score (the best placement score in the full list, which a placement in the
//! bots' words — the top shown — reaches: DESIGN §3); then the master move (the best static-equity placement from the
//! bots' words) advances the board, its tiles leaving the rack and the bag refilling it. Generated offline into packs:
//! data/d/<sha256>/puzzles.bin.gz (research/tools/puzzles).
//!
//! Pack, version 1: 1 ‖ seq varint ‖ lp(ruleset, crates/rules encoding) ‖ first day varint (days since 1970-01-01 of the
//! player's local date) ‖ day count varint ‖ per day, TURNS × (lp(rack codes, ascending) ‖ lp(master move) ‖ lp(top
//! move)), moves in rules' encoding. A date plays from the covering pack with the highest seq (the newest: a lexicon,
//! bots'-vocabulary or board switch's pack wins over older ones from its first date). Racks are stored, not a bag seed,
//! so reading a pack needs no dealing code.
use crate::{Engine, Rng, oracle};
use rules::codec::{Reader, Writer};
use rules::{Error, Move, Rules, TileSet};

pub const TURNS: usize = 5;
pub const VERSION: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Turn {
    pub rack: Vec<u8>,
    pub master: Move,
    pub top: Move,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pack {
    pub seq: u32,
    pub ruleset: Vec<u8>,
    pub first: u32,
    pub days: Vec<[Turn; TURNS]>,
}

impl Pack {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(VERSION).varint(self.seq as u64).bytes(&self.ruleset).varint(self.first as u64).varint(self.days.len() as u64);
        for t in self.days.iter().flatten() {
            w.bytes(&t.rack).bytes(&t.master.encode()).bytes(&t.top.encode());
        }
        w.0
    }

    /// The bytes' structure only; `boards` checks a day's moves.
    pub fn decode(bytes: &[u8]) -> Result<Pack, Error> {
        let mut r = Reader(bytes);
        if r.u8()? != VERSION {
            return Err(Error::Malformed);
        }
        let seq = u32::try_from(r.varint()?).map_err(|_| Error::Malformed)?;
        let ruleset = r.bytes(4096)?.to_vec();
        let first = u32::try_from(r.varint()?).map_err(|_| Error::Malformed)?;
        let n = r.count(r.0.len() / (3 * TURNS))?;
        let mut days = Vec::with_capacity(n);
        for _ in 0..n {
            let mut turn = || -> Result<Turn, Error> {
                let rack = r.bytes(64)?.to_vec();
                let master = Move::decode(r.bytes(64)?)?;
                Ok(Turn { rack, master, top: Move::decode(r.bytes(64)?)? })
            };
            days.push([turn()?, turn()?, turn()?, turn()?, turn()?]);
        }
        r.end()?;
        Ok(Pack { seq, ruleset, first, days })
    }

    pub fn day(&self, day: u32) -> Option<&[Turn; TURNS]> {
        self.days.get(day.checked_sub(self.first)? as usize)
    }
}

/// The board each turn is played on (TURNS + 1 boards: before each turn, then after the last), each master and top
/// move checked: a legal placement of that turn's rack.
pub fn boards(rules: &Rules, day: &[Turn; TURNS]) -> Result<Vec<Vec<u8>>, Error> {
    let mut boards = vec![vec![0; rules.layout().area()]];
    for t in day {
        let board = &boards[boards.len() - 1];
        rules.check_position(board, &t.rack)?;
        place(rules, board, &t.rack, &t.top)?;
        let after = place(rules, board, &t.rack, &t.master)?.0;
        boards.push(after);
    }
    Ok(boards)
}

/// `mv` played from `rack` on `board`, if it is a legal placement of rack tiles (words unchecked): the board after it,
/// its words and score, and the tiles left on the rack.
pub fn place(rules: &Rules, board: &[u8], rack: &[u8], mv: &Move) -> Result<(Vec<u8>, rules::Analysis, Vec<u8>), Error> {
    let a = rules::analyze(rules, board, mv)?;
    let Move::Place { down, row, col, tiles } = mv else { return Err(Error::BadPlacement) };
    let (mut left, mut after) = (rack.to_vec(), board.to_vec());
    let cols = rules.layout().cols() as usize;
    for (i, &c) in tiles.iter().enumerate().filter(|(_, c)| **c != 0) {
        let k = left.iter().position(|&t| t == TileSet::rack_tile(c)).ok_or(Error::NotOnRack)?;
        left.swap_remove(k);
        let (r, cc) = if *down { (*row as usize + i, *col as usize) } else { (*row as usize, *col as usize + i) };
        after[r * cols + cc] = c;
    }
    Ok((after, a, left))
}

/// A day's puzzle from the bag `seed` shuffles, or None when a turn's rack has no placement in the bots' words, or none
/// there reaching the full list's best score (the caller tries the next seed).
pub fn generate(engine: &mut Engine, seed: u64) -> Option<[Turn; TURNS]> {
    let rules = engine.rules().clone();
    let mut bag = rules.tiles().deck();
    let mut rng = Rng(seed);
    for i in (1..bag.len()).rev() {
        bag.swap(i, (rng.next() % (i as u64 + 1)) as usize);
    }
    let mut board = vec![0; rules.layout().area()];
    let mut rack = Vec::new();
    let mut turns = Vec::with_capacity(TURNS);
    for _ in 0..TURNS {
        while rack.len() < rules.rack_size() as usize {
            rack.push(bag.pop()?);
        }
        rack.sort_unstable();
        let placements = |o: &mut oracle::Oracle| -> Vec<oracle::Valued> {
            o.top(&board, &rack, usize::MAX).iter().map(oracle::valued).filter(|m| matches!(m.mv, Move::Place { .. })).collect()
        };
        // best first by equity; the top, the first bots'-words placement reaching the full list's best score
        let bots = placements(engine.bots());
        let master = bots.first()?.mv.clone();
        let best = placements(engine.oracle()).iter().map(|m| m.score).max()?;
        let top = bots.into_iter().find(|m| m.score == best)?.mv;
        let (after, _, left) = place(&rules, &board, &rack, &master).ok()?;
        turns.push(Turn { rack: std::mem::replace(&mut rack, left), master, top });
        board = after;
    }
    turns.try_into().ok()
}
