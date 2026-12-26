//! The pinned luck accounting (DESIGN §6b): review's luck, even luck's steering and its re-check, as ops on bytes so
//! the same code runs native and as a glue-free wasm module (`abi`, feature `abi`; build-accounting.sh), pinned by its
//! hash with a leave table: a game names both by hash (a friend game in the Offer's terms, a bot game in its record) and
//! runs on them for life. Integer-only, so every device computes the same numbers; the word set is the ruleset's
//! pinned lexicon.
//!
//! Every reply is a status byte (0 ok, else `Status`) then the op's output. `lp` is a varint length then bytes; `key` is
//! the game's 32-byte luck key (the referee's Deal key; a bot game's: its seed as 8 bytes little-endian, then 24 zeros —
//! `LocalGame::luck_key`), the luck sampler's seed `luck_seed_of(key)`.
use crate::{LUCK_SAMPLES, Oracle, luck_seed_of};
use rules::codec::{Reader, Writer};
use rules::{Lexicon, LexiconForm, Move, Rules, Transcript};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Status {
    /// The input doesn't parse, or a lexicon isn't the one its ruleset pins.
    Malformed = 1,
    /// The rules refuse the transcript or move, or the blocks aren't the bag's next two.
    Refused = 2,
    /// The graph or the leave table doesn't load.
    BadTables = 3,
    /// Nothing loaded: LOAD first.
    NotLoaded = 4,
    UnknownOp = 5,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Op {
    /// (nothing) → format version u8 (`VERSION`) ‖ K varint (`LUCK_SAMPLES`): what this module's ops read and write. Op
    /// 0 and its reply's first byte never change, so a host can ask any pinned module which format it speaks.
    Info = 0,
    /// lp(ruleset) ‖ lp(lexicon: in the ruleset's form, checked against its pin) ‖ lp(leave table, uncompressed) → (nothing).
    /// Builds the move generator's graph and tables (~1 s) and replaces what was loaded (a failed LOAD leaves nothing
    /// loaded).
    Load = 1,
    /// lp(transcript) ‖ key → count ‖ (seat u8 ‖ millipoints i64 LE)… per draw, openings first: each draw's luck
    /// (`Oracle::game_luck`); a seat's luck is the sum of its draws'.
    Luck = 2,
    /// lp(move) ‖ lp(exchanged) ‖ then the referee's Steer reply as it comes: lp(block 0) ‖ lp(block 1) ‖ lp(transcript:
    /// the game so far) ‖ key → choice u8: even luck's bit for the mover's draw (`Oracle::steer_next`; 0 when block 1 is
    /// empty, the referee's "no choice"). The settled
    /// balance is kept between calls for the same game (a few games), from before the choice is computed, so a STEER
    /// with no choice (a pass's: both blocks empty) settles it ahead of the next.
    Steer = 3,
    /// lp(transcript) ‖ key ‖ count ‖ (choice u8 ‖ lp(the block not taken, in draw order: empty without a choice))… per
    /// turn (the tail of the referee's Deal) → checked varint ‖ count ‖ (turn index varint ‖ gain zigzag varint)…: each
    /// choice the turns made re-steered (DESIGN §6b "every even-luck block choice re-verifiable"), and the turns whose
    /// choice differs, each with V(keep + block taken) − V(keep + block not taken) on the board after its move,
    /// millipoints (above 0: the drawer took the better block).
    Check = 4,
}

/// The format version INFO reports.
pub const VERSION: u8 = 1;

/// The few games whose settled balance STEER keeps (a page plays a handful at once).
const GAMES: usize = 8;

#[derive(Default)]
pub struct Accounting {
    oracle: Option<Oracle>,
    /// Per game (its key): the transcript and the settled balance last computed, the most recent first.
    finals: Vec<([u8; 32], Transcript, ([i64; 2], usize))>,
}

fn bad<E>(_: E) -> Status {
    Status::Malformed
}

fn refused<E>(_: E) -> Status {
    Status::Refused
}

fn transcript(r: &mut Reader) -> Result<Transcript, Status> {
    Transcript::decode(r.bytes(1 << 20).map_err(bad)?).map_err(bad)
}

impl Accounting {
    /// One op on its input: the status-first reply.
    pub fn call(&mut self, op: u32, input: &[u8]) -> Vec<u8> {
        match self.run(op, input) {
            Ok(out) => [&[0][..], &out].concat(),
            Err(s) => vec![s as u8],
        }
    }

    fn run(&mut self, op: u32, input: &[u8]) -> Result<Vec<u8>, Status> {
        let mut r = Reader(input);
        let mut w = Writer::default();
        if op == Op::Info as u32 {
            r.end().map_err(bad)?;
            w.u8(VERSION).varint(LUCK_SAMPLES as u64);
            return Ok(w.0);
        }
        if op == Op::Load as u32 {
            self.oracle = None;
            self.finals.clear();
            let rules = Rules::decode(r.bytes(1 << 16).map_err(bad)?).map_err(bad)?;
            let lexicon = r.bytes(1 << 26).map_err(bad)?;
            let leaves = r.bytes(1 << 26).map_err(bad)?;
            r.end().map_err(bad)?;
            let id = rules.ruleset().lexicon.clone();
            let list = match id.form {
                LexiconForm::Dawg => crate::graph_list(rules.tiles(), lexicon, &id.hash).map_err(bad)?,
                LexiconForm::List => {
                    Lexicon::of(lexicon, &rules).map_err(bad)?;
                    lexicon.to_vec()
                }
            };
            let kwg = rules::build_kwg(rules.tiles(), &list).map_err(|_| Status::BadTables)?;
            // wolges' anagram tables: every op values a batch (K movegens a draw), ~2.5× faster for ~0.4 s more LOAD
            self.oracle = Some(Oracle::new(Arc::new(rules), &kwg, leaves, true).map_err(|_| Status::BadTables)?);
            return Ok(w.0);
        }
        if !(Op::Luck as u32..=Op::Check as u32).contains(&op) {
            return Err(Status::UnknownOp);
        }
        let oracle = self.oracle.as_mut().ok_or(Status::NotLoaded)?;
        match op {
            o if o == Op::Luck as u32 => {
                let t = transcript(&mut r)?;
                let key: [u8; 32] = r.arr().map_err(bad)?;
                r.end().map_err(bad)?;
                let draws = oracle.game_luck(&t, LUCK_SAMPLES, luck_seed_of(&key)).map_err(refused)?;
                w.varint(draws.len() as u64);
                for (seat, l) in draws {
                    w.u8(seat).raw(&l.to_le_bytes());
                }
            }
            o if o == Op::Steer as u32 => {
                let mv = Move::decode(r.bytes(64).map_err(bad)?).map_err(bad)?;
                let exchanged = r.bytes(64).map_err(bad)?.to_vec();
                let (b0, b1) = (r.bytes(64).map_err(bad)?.to_vec(), r.bytes(64).map_err(bad)?.to_vec());
                let t = transcript(&mut r)?;
                let key: [u8; 32] = r.arr().map_err(bad)?;
                r.end().map_err(bad)?;
                let seed = luck_seed_of(&key);
                // the settled values carry over while the game (key, openings, earlier turns) is the same
                let at = self.finals.iter().position(|(k, _, _)| *k == key);
                let from = match at.map(|i| &self.finals[i]) {
                    Some((_, prior, f)) if prior.opening == t.opening && t.turns.starts_with(&prior.turns) => *f,
                    _ => ([0, 0], 0),
                };
                let finals = oracle.steering_finals(&t, LUCK_SAMPLES, seed, from).map_err(refused)?;
                if let Some(i) = at {
                    self.finals.remove(i);
                }
                self.finals.insert(0, (key, t.clone(), finals));
                self.finals.truncate(GAMES);
                // the referee's reply with block 1 empty: no choice, so 0
                let second = !b1.is_empty() && oracle.steer_next(&t, &mv, &exchanged, [&b0, &b1], seed, Some(finals)).map_err(refused)?;
                w.u8(second as u8);
            }
            _ => {
                let t = transcript(&mut r)?;
                let seed = luck_seed_of(&r.arr().map_err(bad)?);
                let n = r.count(t.turns.len()).map_err(bad)?;
                let mut choices = Vec::with_capacity(n);
                for _ in 0..n {
                    let bit = match r.u8().map_err(bad)? {
                        b @ (0 | 1) => b == 1,
                        _ => return Err(Status::Malformed),
                    };
                    choices.push((bit, r.bytes(64).map_err(bad)?.to_vec()));
                }
                r.end().map_err(bad)?;
                if n != t.turns.len() {
                    return Err(Status::Malformed);
                }
                let mut before = Transcript { opening: t.opening.clone(), turns: Vec::new(), stop: None };
                let (mut finals, mut checked, mut differ) = (([0, 0], 0), 0u64, Vec::new());
                for (i, (turn, (bit, other))) in t.turns.iter().zip(&choices).enumerate() {
                    if !other.is_empty() {
                        let blocks: [&[u8]; 2] = if *bit { [other, &turn.drawn] } else { [&turn.drawn, other] };
                        finals = oracle.steering_finals(&before, LUCK_SAMPLES, seed, finals).map_err(refused)?;
                        // steer_next's two steps, kept apart for the values of a differing choice
                        let s = oracle.steer_inputs(&before, &turn.mv, &turn.returned, blocks, seed, Some(finals)).map_err(refused)?;
                        let diff = s.balance[s.seat as usize] - s.balance[1 - s.seat as usize];
                        if oracle.steer(&s.board, &s.keep, blocks, diff) != *bit {
                            let value = |o: &mut Oracle, b: &[u8]| o.value(&s.board, &[&s.keep[..], b].concat()) as i64;
                            differ.push((i, value(oracle, &turn.drawn) - value(oracle, other)));
                        }
                        checked += 1;
                    }
                    before.turns.push(turn.clone());
                }
                w.varint(checked).varint(differ.len() as u64);
                for (i, gain) in differ {
                    w.varint(i as u64).varint(((gain << 1) ^ (gain >> 63)) as u64);
                }
            }
        }
        Ok(w.0)
    }
}
