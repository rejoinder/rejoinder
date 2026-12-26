//! A bot or local game (DESIGN §6: local RNG, the bag fixed at creation): rules::Game plus a seeded bag, recording the
//! transcript that review and luck accounting read. The seed and the transcript restore it exactly.
use crate::{Engine, Rng};
use rules::{Error, Game, Lexicon, Move, Played, Rules, Stop, Transcript, Turn};
use std::sync::Arc;

pub struct LocalGame {
    game: Game,
    seed: u64,
    /// Draw order: tiles come off the end.
    bag: Vec<u8>,
    transcript: Transcript,
    rng: Rng,
    /// Even luck: the settled draws' luck summed per seat and how many draws that covers (`Oracle::steering_finals`).
    steer_finals: ([i64; 2], usize),
}

impl LocalGame {
    /// The deck shuffled from `seed`; seat 0 is dealt first.
    pub fn new(rules: Arc<Rules>, seed: u64) -> Result<LocalGame, Error> {
        let mut rng = Rng(seed);
        let mut bag = rules.tiles().deck();
        for i in (1..bag.len()).rev() {
            bag.swap(i, (rng.next() % (i as u64 + 1)) as usize);
        }
        let mut opening = [Vec::new(), Vec::new()];
        for rack in &mut opening {
            let n = (rules.rack_size() as usize).min(bag.len());
            *rack = bag.split_off(bag.len() - n);
        }
        let game = Game::new(rules, [&opening[0], &opening[1]])?;
        Ok(LocalGame {
            game,
            seed,
            bag,
            transcript: Transcript { opening, turns: Vec::new(), stop: None },
            rng,
            steer_finals: ([0, 0], 0),
        })
    }

    /// The game `seed` deals, with the transcript's turns replayed (words checked when `lexicon` is given) and its
    /// stop applied; refused unless its opening and each turn's draw are the seeded bag's.
    pub fn restore(rules: Arc<Rules>, seed: u64, t: &Transcript, lexicon: Option<&Lexicon>) -> Result<LocalGame, Error> {
        let mut g = LocalGame::new(rules, seed)?;
        if g.transcript.opening != t.opening {
            return Err(Error::BadDraw);
        }
        for turn in &t.turns {
            // even luck: the choice the record's draw shows (the next block only if the top one isn't it)
            let second = g.blocks(&turn.mv, &turn.returned).is_some_and(|([b0, b1], _)| b0 != turn.drawn && b1 == turn.drawn);
            g.play_choosing(&turn.mv, &turn.returned, second, lexicon)?;
            if g.transcript.turns.last().is_none_or(|last| last != turn) {
                return Err(Error::BadDraw);
            }
        }
        match t.stop {
            Some(Stop::Forfeit(seat)) => g.resign(seat)?,
            Some(Stop::Claimed) => g.claim_end()?,
            Some(Stop::Agreed) => g.agree_end()?,
            None => {}
        }
        Ok(g)
    }

    /// The game as it was before the last `n` turns, a resignation, claim or agreement counting as the last.
    pub fn undo(&mut self, n: usize) -> Result<(), Error> {
        let mut t = self.transcript.clone();
        let n = if n > 0 && t.stop.take().is_some() { n - 1 } else { n };
        let keep = t.turns.len().saturating_sub(n);
        t.turns.truncate(keep);
        *self = LocalGame::restore(self.game.rules().clone(), self.seed, &t, None)?;
        Ok(())
    }

    /// `seat` resigns: the game ends, that seat losing.
    pub fn resign(&mut self, seat: u8) -> Result<(), Error> {
        if self.game.ended().is_some() || seat > 1 {
            return Err(Error::NotYourTurn);
        }
        self.game.forfeit(seat);
        self.transcript.stop = Some(Stop::Forfeit(seat));
        Ok(())
    }

    /// The seat to move claims the end after the scoreless run, scores standing (`Game::claim_end`).
    pub fn claim_end(&mut self) -> Result<(), Error> {
        self.game.claim_end(self.game.to_move())?;
        self.transcript.stop = Some(Stop::Claimed);
        Ok(())
    }

    /// Both agree to end now, scores standing (`Game::agree_end`).
    pub fn agree_end(&mut self) -> Result<(), Error> {
        if self.game.ended().is_some() {
            return Err(Error::NotYourTurn);
        }
        self.game.agree_end();
        self.transcript.stop = Some(Stop::Agreed);
        Ok(())
    }

    pub fn game(&self) -> &Game {
        &self.game
    }

    pub fn seed(&self) -> u64 {
        self.seed
    }

    pub fn rack(&self, seat: u8) -> Vec<u8> {
        self.game.rack(seat).to_vec()
    }

    /// Applies the move of the seat to move (`exchanged`: an exchange's tiles), drawing from the bag (the top block
    /// under even luck: `play_even` chooses); an exchange's tiles go back at random places, after its draw or before
    /// it as the exchange rule says. Words are checked when `lexicon` is given.
    pub fn play(&mut self, mv: &Move, exchanged: &[u8], lexicon: Option<&Lexicon>) -> Result<Played, Error> {
        self.play_choosing(mv, exchanged, false, lexicon)
    }

    /// The bag as the move's draw finds it (an exchange's tiles back in it first under the return-first rules), the
    /// number drawn, and the random state after any return.
    fn before_draw(&self, mv: &Move, exchanged: &[u8]) -> (Vec<u8>, usize, Rng) {
        let returned = if matches!(mv, Move::Exchange { .. }) { exchanged } else { &[] };
        let (mut bag, mut rng) = (self.bag.clone(), Rng(self.rng.0));
        if self.game.rules().ruleset().exchange.returns_first() {
            put_back(&mut bag, &mut rng, returned);
        }
        let n = match mv {
            Move::Place { .. } => mv.placed().min(bag.len()),
            Move::Exchange { count } => (*count as usize).min(bag.len()),
            Move::Pass => 0,
        };
        (bag, n, rng)
    }

    /// Under even luck (`DrawRule::TwoBlock`), the two blocks the move's draw chooses between, in draw order, and the
    /// bag's contents before it; None without a choice (uniform draws, nothing drawn, fewer than 2n tiles).
    pub fn blocks(&self, mv: &Move, exchanged: &[u8]) -> Option<([Vec<u8>; 2], Vec<u8>)> {
        let (bag, n, _) = self.before_draw(mv, exchanged);
        if !self.game.rules().may_choose(n, bag.len()) {
            return None;
        }
        let l = bag.len();
        let block = |r: core::ops::Range<usize>| bag[r].iter().rev().copied().collect::<Vec<u8>>();
        Some(([block(l - n..l), block(l - 2 * n..l - n)], bag))
    }

    /// `play` with even luck's choice bit: `second` takes the next block (`bag[n..2n]`), the top one staying on top;
    /// refused (BadDraw) where there is no choice.
    pub fn play_choosing(&mut self, mv: &Move, exchanged: &[u8], second: bool, lexicon: Option<&Lexicon>) -> Result<Played, Error> {
        if second && self.blocks(mv, exchanged).is_none() {
            return Err(Error::BadDraw);
        }
        let returned = if matches!(mv, Move::Exchange { .. }) { exchanged } else { &[] };
        let (mut bag, n, mut rng) = self.before_draw(mv, exchanged);
        let l = bag.len();
        let taken = if second { l - 2 * n..l - n } else { l - n..l };
        let drawn: Vec<u8> = bag[taken.clone()].iter().rev().copied().collect();
        let played = self.game.play(self.game.to_move(), mv, &drawn, returned, lexicon)?;
        bag.drain(taken);
        if !self.game.rules().ruleset().exchange.returns_first() {
            put_back(&mut bag, &mut rng, returned);
        }
        (self.bag, self.rng) = (bag, rng);
        self.transcript.turns.push(Turn { mv: mv.clone(), drawn, returned: returned.to_vec() });
        Ok(played)
    }

    /// `play` under even luck with the choice `engine` steers (`Oracle::steer_next`, the settled balance kept by
    /// `steering_finals`, the game's luck seed). Without a choice, `play`.
    pub fn play_even(&mut self, engine: &mut Engine, mv: &Move, exchanged: &[u8], lexicon: Option<&Lexicon>) -> Result<Played, Error> {
        let Some(([b0, b1], _)) = self.blocks(mv, exchanged) else {
            return self.play(mv, exchanged, lexicon);
        };
        // the move is refused as the rules refuse it (words, rack, exchange rule) before steering looks at it: tried on a
        // copy with the top block, which either block would equally pass
        let returned = if matches!(mv, Move::Exchange { .. }) { exchanged } else { &[] };
        self.game.clone().play(self.game.to_move(), mv, &b0, returned, lexicon)?;
        let finals = self.steering_finals(engine)?;
        let second = engine
            .oracle()
            .steer_next(&self.transcript, mv, exchanged, [&b0, &b1], self.luck_seed(), Some(finals))
            .map_err(|_| Error::BadDraw)?;
        self.play_choosing(mv, exchanged, second, lexicon)
    }

    /// The settled draws' luck per seat, as review will show it, and how many draws that covers (kept across moves).
    pub fn steering_finals(&mut self, engine: &mut Engine) -> Result<([i64; 2], usize), Error> {
        self.steer_finals = engine
            .oracle()
            .steering_finals(&self.transcript, crate::LUCK_SAMPLES, self.luck_seed(), self.steer_finals)
            .map_err(|_| Error::BadDraw)?;
        Ok(self.steer_finals)
    }


    pub fn transcript(&self) -> &Transcript {
        &self.transcript
    }

    /// The seed `Oracle::game_luck` samples this game's draws with.
    pub fn luck_seed(&self) -> u64 {
        crate::luck_seed(self.seed)
    }

    /// The 32-byte luck key the accounting module takes for this game (`luck_seed_of` of it is `luck_seed`): the seed
    /// little-endian, then zeros.
    pub fn luck_key(&self) -> [u8; 32] {
        let mut key = [0; 32];
        key[..8].copy_from_slice(&self.seed.to_le_bytes());
        key
    }

    /// Per turn, even luck's choice and the block not taken (empty without a choice), as the referee's Deal gives a
    /// friend game's: what the accounting module's CHECK re-steers.
    pub fn choices(&self) -> Result<Vec<(bool, Vec<u8>)>, Error> {
        let mut g = LocalGame::new(self.game.rules().clone(), self.seed)?;
        let mut out = Vec::with_capacity(self.transcript.turns.len());
        for turn in &self.transcript.turns {
            let c = match g.blocks(&turn.mv, &turn.returned) {
                Some(([b0, b1], _)) if b0 != turn.drawn && b1 == turn.drawn => (true, b0),
                Some(([_, b1], _)) => (false, b1),
                None => (false, Vec::new()),
            };
            g.play_choosing(&turn.mv, &turn.returned, c.0, None)?;
            out.push(c);
        }
        Ok(out)
    }
}


fn put_back(bag: &mut Vec<u8>, rng: &mut Rng, returned: &[u8]) {
    for &t in returned {
        let at = (rng.next() % (bag.len() as u64 + 1)) as usize;
        bag.insert(at, t);
    }
}
