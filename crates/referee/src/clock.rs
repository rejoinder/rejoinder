//! Clocks (DESIGN §7). The time control is part of the Offer, so both referees charge every move alike, from signed
//! fields only (the charge itself is crate::game's: from the mover's stated receipt to its signing time). v1's clock is
//! correspondence only (live clocks arrive with P1 as a new protocol version): a charge is spent from the bank only
//! beyond the per-move limit, and a Turn charged past limit + bank is late — it spends the whole bank (Clock::exhaust)
//! and loses to a claim signed before it (crate::game). The bank is never refilled.
use crate::codec::{Reader, Writer};
use crate::{Error, Result};

/// Longest accepted duration (400 days, ms), so no sum of them overflows.
const MAX_MS: u64 = 400 * 24 * 3600 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TimeControl {
    /// Free time per move (ms); 0 untimed (the bank 0 too).
    pub limit: u64,
    /// Starting bank (ms), spent only beyond the limit.
    pub bank: u64,
}

impl TimeControl {
    /// limit ‖ bank (varints, ms); untimed is 0 ‖ 0 (a timed control has a per-move limit: G = min(24 h, limit) stands
    /// in for an unknown receipt).
    pub fn encode(&self, w: &mut Writer) {
        w.varint(self.limit).varint(self.bank);
    }

    pub fn decode(r: &mut Reader) -> Result<TimeControl> {
        let mut ms = || r.varint().and_then(|v| if v <= MAX_MS { Ok(v) } else { Err(Error::Malformed) });
        let (limit, bank) = (ms()?, ms()?);
        if limit == 0 && bank != 0 {
            return Err(Error::Malformed);
        }
        Ok(TimeControl { limit, bank })
    }

    pub fn timed(&self) -> bool {
        self.limit != 0
    }
}

/// Both seats' banks (ms; never below 0).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Clock {
    pub bank: [i64; 2],
}

impl Clock {
    pub fn new(tc: &TimeControl) -> Clock {
        Clock { bank: [tc.bank as i64; 2] }
    }

    /// The most seat `p` may be charged for its next move.
    pub fn allowance(&self, tc: &TimeControl, p: usize) -> i64 {
        (tc.limit as i64).saturating_add(self.bank[p])
    }

    /// Charges seat `p` for `charge` ms; false (and nothing charged) when that runs past its allowance.
    pub fn charge(&mut self, tc: &TimeControl, p: usize, charge: u64) -> bool {
        if !tc.timed() {
            return true;
        }
        let charge = charge.min(i64::MAX as u64 / 4) as i64;
        if charge > self.allowance(tc, p) {
            return false;
        }
        self.bank[p] = self.bank[p].saturating_sub((charge - tc.limit as i64).max(0));
        true
    }

    /// Spends seat `p`'s whole bank (a move made after its deadline, which continues the game while unclaimed).
    pub fn exhaust(&mut self, p: usize) {
        self.bank[p] = 0;
    }
}
