//! The game state machine (DESIGN §2): seat 0 moves first; both racks are known (the quick deal shows each client the
//! whole deck). Draws come from outside (the deal); the machine checks their count and that they could exist.
use crate::moves::{Move, Word, analyze};
use crate::ruleset::{EndRule, Rules};
use crate::{Error, Lexicon, Result, TileSet};
use alloc::sync::Arc;
use alloc::vec::Vec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ended {
    /// The turns the end rule gives after the bag emptied were played, or the seat to move has no tiles left.
    TurnsPlayed,
    /// This seat, on its turn and in place of a move, claimed the end after the ruleset's scoreless run (DESIGN §2);
    /// scores stand.
    Claimed(u8),
    /// Both agreed to end now; scores stand.
    Agreed,
    /// TURN_CAP turns were played; scores stand.
    TurnCap,
    /// This seat lost off the board; the referee records why.
    Forfeit(u8),
}

/// The most turns a game has: it ends at this count, scores standing (DESIGN §2: one self-index record must hold the
/// game, so at most the referee's RECORD_TURNS, asserted there; re-derived at the v1 freeze). Even, so neither seat gets
/// an extra turn.
pub const TURN_CAP: u32 = 226;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Outcome {
    /// Final scores (tiles left on a rack count nothing), before komi.
    pub scores: [i32; 2],
    /// The ruleset's komi, half points to seat 1.
    pub komi_halves: i16,
    /// None for a draw.
    pub winner: Option<u8>,
}

impl Outcome {
    /// Seat 0's margin with komi, in half points (negative: seat 1 ahead).
    pub fn margin_halves(&self) -> i64 {
        2 * (self.scores[0] as i64 - self.scores[1] as i64) - self.komi_halves as i64
    }
}

/// What applying a move did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Played {
    pub seat: u8,
    pub score: u32,
    /// Words formed by a place, main word first; empty otherwise.
    pub words: Vec<Word>,
    pub bonus: u32,
    pub drew: u8,
}

/// A rack, sorted.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Rack(Vec<u8>);

impl Rack {
    fn len(&self) -> u8 {
        self.0.len() as u8
    }

    fn take(&mut self, tile: u8) -> Result<()> {
        let i = self.0.iter().position(|&t| t == tile).ok_or(Error::NotOnRack)?;
        self.0.remove(i);
        Ok(())
    }

    fn add(&mut self, tiles: &[u8]) {
        self.0.extend_from_slice(tiles);
        sort(&mut self.0);
    }
}

#[derive(Clone, Debug)]
pub struct Game {
    rules: Arc<Rules>,
    board: Vec<u8>,
    scores: [i32; 2],
    racks: [Rack; 2],
    bag: u16,
    to_move: u8,
    turns: u32,
    scoreless: u8,
    /// Turns still to play, from the play that empties the bag on.
    final_turns: Option<u8>,
    ended: Option<Ended>,
}

/// Insertion sort: racks are short, and it keeps a general sort out of the referee.
fn sort(v: &mut [u8]) {
    for i in 1..v.len() {
        let mut j = i;
        while j > 0 && v[j - 1] > v[j] {
            v.swap(j - 1, j);
            j -= 1;
        }
    }
}

impl Game {
    /// `racks`: the two opening racks, seat 0's first.
    pub fn new(rules: Arc<Rules>, racks: [&[u8]; 2]) -> Result<Game> {
        let mut bag = rules.tiles().total();
        let mut out = [Rack(Vec::new()), Rack(Vec::new())];
        for (seat, t) in racks.iter().enumerate() {
            let len = (rules.rack_size() as u16).min(bag) as u8;
            bag -= len as u16;
            if t.len() != len as usize || !t.iter().all(|&x| rules.tiles().is_rack_tile(x)) {
                return Err(Error::BadDraw);
            }
            out[seat].add(t);
        }
        let game = Game {
            board: alloc::vec![0; rules.layout().area()],
            scores: [0, 0],
            racks: out,
            bag,
            to_move: 0,
            turns: 0,
            scoreless: 0,
            final_turns: None,
            ended: None,
            rules,
        };
        game.unseen(&[]).ok_or(Error::BadDraw)?;
        Ok(game)
    }

    /// Tiles in the bag (not on the board or a rack), by rack code, less `also`; None if that would be negative
    /// anywhere (more of a tile than the set has).
    fn unseen(&self, also: &[u8]) -> Option<Vec<u8>> {
        let mut c = self.rules.tiles().counts();
        let mut sub = |t: u8| -> Option<()> {
            let slot = c.get_mut(t as usize)?;
            *slot = slot.checked_sub(1)?;
            Some(())
        };
        for &code in self.board.iter().filter(|&&t| t != 0) {
            sub(TileSet::rack_tile(code))?;
        }
        for r in &self.racks {
            for &t in &r.0 {
                sub(t)?;
            }
        }
        for &t in also {
            sub(t)?;
        }
        Some(c)
    }

    pub fn rules(&self) -> &Arc<Rules> {
        &self.rules
    }
    pub fn board(&self) -> &[u8] {
        &self.board
    }
    pub fn scores(&self) -> [i32; 2] {
        self.scores
    }
    pub fn to_move(&self) -> u8 {
        self.to_move
    }
    pub fn bag(&self) -> u16 {
        self.bag
    }
    pub fn turns(&self) -> u32 {
        self.turns
    }
    pub fn scoreless(&self) -> u8 {
        self.scoreless
    }
    pub fn final_turns(&self) -> Option<u8> {
        self.final_turns
    }
    pub fn ended(&self) -> Option<Ended> {
        self.ended
    }
    pub fn rack_len(&self, seat: u8) -> u8 {
        self.racks[seat as usize & 1].len()
    }
    /// A seat's rack, sorted.
    pub fn rack(&self, seat: u8) -> &[u8] {
        &self.racks[seat as usize & 1].0
    }

    /// Ends the game with `seat` losing off the board (the referee records why); any seat, any time, if not over.
    pub fn forfeit(&mut self, seat: u8) {
        if self.ended.is_none() {
            self.ended = Some(Ended::Forfeit(seat & 1));
        }
    }

    /// Whether the seat to move may claim the end: the game is on and the previous `scoreless_limit − 1` turns (both
    /// seats', as in Scrabble) were scoreless, so the claim is the limit-th (DESIGN §2).
    pub fn may_claim_end(&self) -> bool {
        self.ended.is_none() && self.scoreless as u32 + 1 >= self.rules.ruleset().scoreless_limit as u32
    }

    /// `seat` claims the end in place of a move, scores standing; refused (NotYourTurn) unless it is to move and
    /// `may_claim_end`.
    pub fn claim_end(&mut self, seat: u8) -> Result<()> {
        if seat != self.to_move || !self.may_claim_end() {
            return Err(Error::NotYourTurn);
        }
        self.ended = Some(Ended::Claimed(seat));
        Ok(())
    }

    /// Both seats agreed to end now (the referee checks both declared at this position); scores stand.
    pub fn agree_end(&mut self) {
        if self.ended.is_none() {
            self.ended = Some(Ended::Agreed);
        }
    }

    /// Applies `seat`'s move with the part the board doesn't show: the tiles drawn after it and, for an exchange, the
    /// tiles returned. With `lexicon` None the words aren't checked (a later check must refuse the move if one is
    /// invalid: see [`crate::analyze`]); everything else is. On error nothing changes.
    pub fn play(&mut self, seat: u8, mv: &Move, drawn: &[u8], returned: &[u8], lexicon: Option<&Lexicon>) -> Result<Played> {
        if self.ended.is_some() || seat != self.to_move {
            return Err(Error::NotYourTurn);
        }
        let s = seat as usize;
        let mut next = self.clone();
        let bag_before = self.bag;
        let mut played = Played { seat, score: 0, words: Vec::new(), bonus: 0, drew: 0 };
        match mv {
            Move::Place { down, row, col, tiles } => {
                let a = analyze(&self.rules, &self.board, mv)?;
                if lexicon.is_some_and(|lex| a.invalid_words(lex).next().is_some()) {
                    return Err(Error::InvalidWord);
                }
                if !returned.is_empty() {
                    return Err(Error::BadDraw);
                }
                for &code in tiles.iter().filter(|&&c| c != 0) {
                    next.racks[s].take(TileSet::rack_tile(code))?;
                }
                let cols = self.rules.layout().cols() as usize;
                for (i, &code) in tiles.iter().enumerate() {
                    if code != 0 {
                        let (r, c) = if *down { (*row as usize + i, *col as usize) } else { (*row as usize, *col as usize + i) };
                        next.board[r * cols + c] = code;
                    }
                }
                let n = (a.placed as u16).min(self.bag) as u8;
                next.draw(s, n, drawn, &[])?;
                next.scores[s] = next.scores[s].saturating_add(a.score as i32);
                // a zero-point play is scoreless too, as in Scrabble (DESIGN §2)
                next.scoreless = if a.score == 0 { next.scoreless.saturating_add(1) } else { 0 };
                played.score = a.score;
                played.bonus = a.bonus;
                played.words = a.words;
                played.drew = n;
            }
            Move::Exchange { count } => {
                let n = *count;
                if !self.rules.may_exchange(n as usize, self.bag as usize, self.racks[s].len() as usize) {
                    return Err(Error::BadExchange);
                }
                if returned.len() != n as usize {
                    return Err(Error::BadDraw);
                }
                for &x in returned {
                    next.racks[s].take(x)?;
                }
                if self.rules.ruleset().exchange.returns_first() {
                    // the returned tiles go back first and may be drawn again
                    next.bag += n as u16;
                    next.draw(s, n, drawn, &[])?;
                } else {
                    // drawn first, from the bag as it was: the returned tiles aren't in it yet
                    next.draw(s, n, drawn, returned)?;
                    next.bag += n as u16;
                }
                next.scoreless = next.scoreless.saturating_add(1);
                played.drew = n;
            }
            Move::Pass => {
                if !returned.is_empty() || !drawn.is_empty() {
                    return Err(Error::BadDraw);
                }
                next.scoreless = next.scoreless.saturating_add(1);
            }
        }
        // the seat to move always holds tiles: the bag's emptier drew, and a game whose mover has none has ended
        next.after_turn(seat, bag_before);
        *self = next;
        Ok(played)
    }

    /// Draws `drawn` (`n` tiles) for seat `s`. `pending` are tiles leaving the rack for the bag only after the draw,
    /// so not drawable.
    fn draw(&mut self, s: usize, n: u8, drawn: &[u8], pending: &[u8]) -> Result<()> {
        if drawn.len() != n as usize
            || !drawn.iter().all(|&t| self.rules.tiles().is_rack_tile(t))
            || self.unseen(&[drawn, pending].concat()).is_none()
        {
            return Err(Error::BadDraw);
        }
        self.racks[s].add(drawn);
        self.bag -= n as u16;
        Ok(())
    }

    fn after_turn(&mut self, seat: u8, bag_before: u16) {
        if bag_before == 0 {
            self.final_turns = self.final_turns.map(|t| t.saturating_sub(1));
        } else if self.bag == 0 {
            // the turns after the play that empties the bag (wolges' LastTurns::turns_after for two seats)
            self.final_turns = Some(match self.rules.ruleset().end {
                // the opponent's turn, then the emptier's
                EndRule::LastDrawer => 2,
                // the round finished, then one more: seat 1 moves last
                EndRule::FinalRound => 3 - seat,
            });
        }
        self.turns += 1;
        self.to_move = 1 - seat;
        // with the bag empty a seat out of tiles could only pass, which changes nothing: the game ends instead (under
        // the final round, when a seat has gone out and the turn left is its own)
        let mover_out = self.racks[self.to_move as usize].len() == 0;
        // no forced end after scoreless turns (a claim instead: `claim_end`); a cap bounds the game
        self.ended = if self.bag == 0 && (self.final_turns == Some(0) || mover_out) {
            Some(Ended::TurnsPlayed)
        } else if self.turns >= TURN_CAP {
            Some(Ended::TurnCap)
        } else {
            None
        };
    }

    /// Final scores and winner, once over.
    pub fn outcome(&self) -> Option<Outcome> {
        let ended = self.ended?;
        // tiles left on a rack count nothing
        let mut out = Outcome { scores: self.scores, komi_halves: self.rules.ruleset().komi_halves, winner: None };
        out.winner = match ended {
            Ended::Forfeit(loser) => Some(1 - loser),
            _ => match out.margin_halves() {
                m if m > 0 => Some(0),
                m if m < 0 => Some(1),
                _ => None,
            },
        };
        Some(out)
    }
}
