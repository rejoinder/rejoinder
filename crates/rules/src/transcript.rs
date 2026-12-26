//! A finished (or replayable) game with everything known: what luck accounting and review read. Encoding: seat 0's
//! opening rack, seat 1's (varint-length bytes each), a varint turn count, then per turn the move's encoding, the
//! tiles drawn after it and an exchange's returned tiles (varint-length bytes each), then its [`Stop`]: 0 none, 1 + the
//! seat that forfeited, 3 claimed, 4 agreed.
use crate::codec::{Reader, Writer};
use crate::game::Game;
use crate::moves::Move;
use crate::ruleset::Rules;
use crate::{Error, Result};
use alloc::sync::Arc;
use alloc::vec::Vec;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Turn {
    pub mv: Move,
    pub drawn: Vec<u8>,
    pub returned: Vec<u8>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Transcript {
    pub opening: [Vec<u8>; 2],
    pub turns: Vec<Turn>,
    pub stop: Option<Stop>,
}

/// How a game stopped after its last turn other than by the rules' own ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// This seat (0 or 1) lost off the board; the referee records why.
    Forfeit(u8),
    /// The seat to move claimed the end after the scoreless run (`Game::claim_end`).
    Claimed,
    /// Both agreed to end (`Game::agree_end`).
    Agreed,
}

const MAX_TURNS: usize = crate::game::TURN_CAP as usize;

impl Transcript {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.bytes(&self.opening[0]).bytes(&self.opening[1]).varint(self.turns.len() as u64);
        for t in &self.turns {
            w.bytes(&t.mv.encode()).bytes(&t.drawn).bytes(&t.returned);
        }
        w.u8(match self.stop {
            None => 0,
            Some(Stop::Forfeit(seat)) => {
                debug_assert!(seat < 2, "a forfeit names seat 0 or 1");
                1 + (seat & 1)
            }
            Some(Stop::Claimed) => 3,
            Some(Stop::Agreed) => 4,
        });
        w.0
    }

    pub fn decode(bytes: &[u8]) -> Result<Transcript> {
        let mut r = Reader(bytes);
        let opening = [r.bytes(64)?.to_vec(), r.bytes(64)?.to_vec()];
        let n = r.count(MAX_TURNS)?;
        let mut turns = Vec::with_capacity(n);
        for _ in 0..n {
            let mv = Move::decode(r.bytes(64)?)?;
            turns.push(Turn { mv, drawn: r.bytes(64)?.to_vec(), returned: r.bytes(64)?.to_vec() });
        }
        let stop = match r.u8()? {
            0 => None,
            s @ (1 | 2) => Some(Stop::Forfeit(s - 1)),
            3 => Some(Stop::Claimed),
            4 => Some(Stop::Agreed),
            _ => return Err(Error::Malformed),
        };
        r.end()?;
        Ok(Transcript { opening, turns, stop })
    }

    /// Replays every turn with both racks known, calling `each(game before the turn, turn, game after)`, then the stop
    /// (a forfeit, or a claim — refused unless the scoreless run allows it — or an agreement); words are checked only if
    /// `lexicon` is given. Returns the final game.
    pub fn replay(
        &self,
        rules: Arc<Rules>,
        lexicon: Option<&crate::Lexicon>,
        mut each: impl FnMut(&Game, &Turn, &Game),
    ) -> Result<Game> {
        let mut game = Game::new(rules, [&self.opening[0], &self.opening[1]])?;
        for t in &self.turns {
            let before = game.clone();
            if game.ended().is_some() {
                return Err(Error::NotYourTurn);
            }
            game.play(game.to_move(), &t.mv, &t.drawn, &t.returned, lexicon)?;
            each(&before, t, &game);
        }
        if let Some(stop) = self.stop {
            if game.ended().is_some() {
                return Err(Error::NotYourTurn);
            }
            match stop {
                Stop::Forfeit(seat) => game.forfeit(seat),
                Stop::Claimed => game.claim_end(game.to_move())?,
                Stop::Agreed => game.agree_end(),
            }
        }
        Ok(game)
    }
}
