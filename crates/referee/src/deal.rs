//! The deal (DESIGN §6): both players derive it from the ECDH of their per-game keys the moment the Accept exists, so
//! nothing waits on the other device and every play and exchange return is checked against the mover's real rack. Deck
//! secret D = KDF(ECDH_x, "deck", [protocol version, game id]) — bound to both by DESIGN §6's rule (per-game keys
//! already differ per game: defence in depth); the deck is the ruleset's canonical tile list (codes ascending, each
//! repeated by its count) shuffled with PRF(D, "shuffle"); A's opening rack is deck[0..R), B's deck[R..2R), the bag the
//! rest, drawn from the front (under even luck a draw of n takes bag[0..n] or bag[n..2n] by the Turn's choice bit, the
//! other block staying in front). Coin = KDF(D, "coin")[0] & 1 (0: A starts). An exchange at seq s puts its returned
//! tiles, ascending, back one by one at positions PRF(D, "returns", [s]).below(bag length + 1) — after its draw under
//! the ruleset's Standard exchange, before it (so they may be drawn again) under the return-first ones: the positions
//! depend on the seq and the counts only, never on which tiles came back (DESIGN §6: the simplest canonical rule; a
//! modified exchanger knows the deal anyway).
use crate::hash::{Prf, kdf, varint};
use alloc::vec::Vec;
use rules::Rules;

#[derive(Clone)]
pub struct Deal {
    secret: [u8; 32],
    pub opening: [Vec<u8>; 2],
    pub bag: Vec<u8>,
}

/// The deck secret from the per-game keys' ECDH x coordinate (symmetric in the pair).
pub fn secret(x: &[u8; 32], version: u64, game: &[u8; 32]) -> [u8; 32] {
    kdf(x, "deck", &[&varint(version), game])
}

impl Deal {
    pub fn new(secret: [u8; 32], rules: &Rules) -> Deal {
        let mut deck = rules.tiles().deck();
        Prf::new(&secret, "shuffle", &[]).shuffle(&mut deck);
        let r = (rules.rack_size() as usize).min(deck.len() / 2);
        let opening = [deck[..r].to_vec(), deck[r..2 * r].to_vec()];
        Deal { secret, opening, bag: deck.split_off(2 * r) }
    }

    /// The seat that starts when the Offer leaves it to the coin.
    pub fn coin(&self) -> u8 {
        kdf::<32>(&self.secret, "coin", &[])[0] & 1
    }

    /// A draw of `n` tiles (a refill, an exchange's): the bag's front n, or with `second` (even luck's choice bit,
    /// which the caller has checked with rules::Rules::may_choose) the next n — bag[n..2n], the first block staying in
    /// front.
    pub fn draw(&mut self, n: usize, second: bool) -> Vec<u8> {
        let n = n.min(self.bag.len());
        if second && self.bag.len() >= 2 * n {
            self.bag.drain(n..2 * n).collect()
        } else {
            self.bag.drain(..n).collect()
        }
    }

    /// The blocks a draw of `n` tiles chooses between under even luck: [bag[0..n], bag[n..2n]], the second empty when
    /// the choice isn't `open` (rules::Rules::may_choose).
    pub fn blocks(&self, n: usize, open: bool) -> [Vec<u8>; 2] {
        let second = if open { self.clone().draw(n, true) } else { Vec::new() };
        [self.clone().draw(n, false), second]
    }

    /// The luck sampler's key (engine `luck_seed_of`): one per game, from the deck secret under its own label, so both
    /// clients' review and skill-adjusted result agree (DESIGN §6b); even luck's steering samples with it too (engine
    /// Bots.steer), so it balances the luck review shows. Leaves the referee with the whole deal, and under even luck
    /// with Steer to the drawer's worker (a one-way KDF output: it reveals nothing of the deal).
    pub fn luck_key(&self) -> [u8; 32] {
        kdf(&self.secret, "luck", &[])
    }

    /// Puts an exchange's `returned` tiles back at their positions for seq `seq`.
    pub fn put_back(&mut self, returned: &[u8], seq: u32) {
        if returned.is_empty() {
            return;
        }
        let mut prf = Prf::new(&self.secret, "returns", &[&varint(seq as u64)]);
        for &t in returned {
            let at = prf.below(self.bag.len() as u32 + 1) as usize;
            self.bag.insert(at, t);
        }
    }
}
