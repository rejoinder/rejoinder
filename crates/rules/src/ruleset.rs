//! A ruleset as data (DESIGN §2) and its canonical encoding: version 1, then board text, tile text (varint-length
//! bytes), rack size, full-rack bonus (varint), exchange rule, end rule, scoreless limit, validation, lexicon
//! name (bytes), lexicon form (a byte) and the SHA-256 of the lexicon in that form (32 bytes), komi in half points
//! (zigzag varint), draw rule.
//! `hash` = BIP-340-style tagged SHA-256 with tag "rejoinder/ruleset", as the referee tags its hashes.
use crate::codec::{Reader, Writer, unzigzag, zigzag};
use crate::layout::Layout;
use crate::tiles::TileSet;
use crate::{Error, Result};
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use sha2::{Digest, Sha256};

/// Crossplay's tile distribution and values (3 blanks, 100 tiles), the Standard tile set.
pub const STANDARD_TILES: &str = "?\t?\t3\t0\t0\t0\t0\nA\ta\t9\t1\t1\t0\t0\nB\tb\t2\t4\t0\t0\t0\nC\tc\t2\t3\t0\t0\t0\nD\td\t4\t2\t0\t0\t0\nE\te\t12\t1\t1\t0\t0\nF\tf\t2\t4\t0\t0\t0\nG\tg\t3\t4\t0\t0\t0\nH\th\t3\t3\t0\t0\t0\nI\ti\t8\t1\t1\t0\t0\nJ\tj\t1\t10\t0\t0\t0\nK\tk\t1\t6\t0\t0\t0\nL\tl\t4\t2\t0\t0\t0\nM\tm\t2\t3\t0\t0\t0\nN\tn\t5\t1\t0\t0\t0\nO\to\t8\t1\t1\t0\t0\nP\tp\t2\t3\t0\t0\t0\nQ\tq\t1\t10\t0\t0\t0\nR\tr\t6\t1\t0\t0\t0\nS\ts\t5\t1\t0\t0\t0\nT\tt\t6\t1\t0\t0\t0\nU\tu\t3\t2\t1\t0\t0\nV\tv\t2\t6\t0\t0\t0\nW\tw\t2\t5\t0\t0\t0\nX\tx\t1\t8\t0\t0\t0\nY\ty\t2\t4\t0\t0\t0\nZ\tz\t1\t10\t0\t0\t0\n";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExchangeRule {
    /// While the bag holds any tile, up to as many tiles as it holds; draw first, then return (Crossplay as we read it,
    /// pending Davis's check: DESIGN §2, §15).
    Standard = 0,
    /// While the bag holds any tile, up to the whole rack; the returned tiles go back first, so they may be drawn again.
    ReturnFirst = 1,
    /// Return first, as ReturnFirst, but up to as many tiles as the bag holds.
    ReturnFirstWithinBag = 2,
}

impl ExchangeRule {
    /// Whether an exchange's tiles go back to the bag before its draw.
    pub fn returns_first(self) -> bool {
        self != ExchangeRule::Standard
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndRule {
    /// Standard (Crossplay's own rule): once a play empties the bag the other seat moves once, then the emptier
    /// once. Leftovers count nothing.
    LastDrawer = 0,
    /// The final round (DESIGN §2, asked of Davis): the round the bag empties in is finished, then one more, so both
    /// seats move equally often and seat 1 moves last; it ends early once the seat to move holds no tiles (its turn
    /// could only be a pass). Leftovers count nothing.
    FinalRound = 1,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Validation {
    /// Words are checked as tiles are placed; an invalid play can't be submitted.
    Live,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawRule {
    /// Tiles come in the deal's random order.
    Uniform = 0,
    /// "Even luck" (DESIGN §6b): a draw of n tiles (a refill or an exchange's) takes `bag[0..n]` or `bag[n..2n]` by
    /// the turn's choice bit, the other block going back to the front; the bit must be 0 when the bag holds fewer than
    /// 2n tiles or nothing is drawn. The drawer's page chooses it (unverified: `engine::Oracle::steer` is one way); the
    /// referee deals.
    TwoBlock = 1,
}

/// How a lexicon's bytes are read and what its hash pins (DESIGN §3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LexiconForm {
    /// The word graph, the form lexicons ship in: a DAWG in wolges' layout (32-bit little-endian nodes, tile << 24 |
    /// accepts << 23 | end of siblings << 22 | arc index; node 0's arc is the root; siblings in any order), letters as
    /// tile codes, pinned by the SHA-256 of its bytes.
    Dawg = 0,
    /// The canonical sorted word list ([`crate::Lexicon`]), pinned by the SHA-256 of its text — the hash of the word
    /// set enumerated in order: the pin for P2's player-built lists (each client canonicalises the list; the referee
    /// bisects it) and for tools holding a list.
    List = 1,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LexiconId {
    pub name: String,
    pub form: LexiconForm,
    /// SHA-256 of the lexicon's bytes in its form.
    pub hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ruleset {
    pub board: String,
    pub tiles: String,
    pub rack_size: u8,
    /// Points for playing a full rack.
    pub bingo_bonus: u16,
    pub exchange: ExchangeRule,
    pub end: EndRule,
    /// The scoreless run after which the end may be claimed (DESIGN §2): the seat to move may claim it, scores
    /// standing, once the previous `scoreless_limit − 1` turns (passes, exchanges and zero-score plays, either seat)
    /// were scoreless — the claim is the limit-th. No forced end.
    pub scoreless_limit: u8,
    pub validation: Validation,
    pub lexicon: LexiconId,
    /// Half points added to seat 1's final score (seat 0 moves first); negative favours seat 0.
    pub komi_halves: i16,
    pub draw: DrawRule,
}

const VERSION: u8 = 1;

pub(crate) fn tagged(name: &str, data: &[u8]) -> [u8; 32] {
    let t: [u8; 32] = Sha256::new().chain_update(b"rejoinder/").chain_update(name.as_bytes()).finalize().into();
    Sha256::new().chain_update(t).chain_update(t).chain_update(data).finalize().into()
}

impl Ruleset {
    /// DESIGN §2's Standard rules on the given board (board A, data/board.txt) and lexicon: the final round (equal
    /// turns), no komi, ties standing.
    pub fn standard(board: &str, lexicon: LexiconId) -> Ruleset {
        Ruleset {
            board: board.to_string(),
            tiles: STANDARD_TILES.to_string(),
            rack_size: 7,
            bingo_bonus: 40,
            exchange: ExchangeRule::Standard,
            end: EndRule::FinalRound,
            scoreless_limit: 6,
            validation: Validation::Live,
            lexicon,
            komi_halves: 0,
            draw: DrawRule::Uniform,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(VERSION).bytes(self.board.as_bytes()).bytes(self.tiles.as_bytes()).u8(self.rack_size);
        w.varint(self.bingo_bonus as u64).u8(self.exchange as u8).u8(self.end as u8).u8(self.scoreless_limit);
        match self.validation {
            Validation::Live => w.u8(0),
        };
        w.bytes(self.lexicon.name.as_bytes()).u8(self.lexicon.form as u8).raw(&self.lexicon.hash);
        w.varint(zigzag(self.komi_halves as i64)).u8(self.draw as u8);
        w.0
    }

    /// Strict: only an encoding `encode` could have produced, with every field in range.
    pub fn decode(bytes: &[u8]) -> Result<Ruleset> {
        let mut r = Reader(bytes);
        if r.u8()? != VERSION {
            return Err(Error::Malformed);
        }
        let text = |r: &mut Reader| -> Result<String> {
            core::str::from_utf8(r.bytes(4096)?).map(ToString::to_string).map_err(|_| Error::Malformed)
        };
        let board = text(&mut r)?;
        let tiles = text(&mut r)?;
        let rack_size = r.u8()?;
        let bingo_bonus = r.count(u16::MAX as usize)? as u16;
        let exchange = match r.u8()? {
            0 => ExchangeRule::Standard,
            1 => ExchangeRule::ReturnFirst,
            2 => ExchangeRule::ReturnFirstWithinBag,
            _ => return Err(Error::Malformed),
        };
        let end = match r.u8()? {
            0 => EndRule::LastDrawer,
            1 => EndRule::FinalRound,
            _ => return Err(Error::Malformed),
        };
        let scoreless_limit = r.u8()?;
        let validation = match r.u8()? {
            0 => Validation::Live,
            _ => return Err(Error::Malformed),
        };
        let name = text(&mut r)?;
        let form = match r.u8()? {
            0 => LexiconForm::Dawg,
            1 => LexiconForm::List,
            _ => return Err(Error::Malformed),
        };
        let hash = r.arr()?;
        let komi = unzigzag(r.varint()?);
        let komi_halves = i16::try_from(komi).map_err(|_| Error::Malformed)?;
        let draw = match r.u8()? {
            0 => DrawRule::Uniform,
            1 => DrawRule::TwoBlock,
            _ => return Err(Error::Malformed),
        };
        r.end()?;
        let rs = Ruleset {
            board, tiles, rack_size, bingo_bonus, exchange, end, scoreless_limit, validation,
            lexicon: LexiconId { name, form, hash }, komi_halves, draw,
        };
        if rs.encode() != bytes {
            return Err(Error::Malformed);
        }
        Ok(rs)
    }

    pub fn hash(&self) -> [u8; 32] {
        tagged("ruleset", &self.encode())
    }
}

/// A bound on any single play's score (wolges' `most_one_play_can_score`), small enough that a play fits wolges' i32
/// millipoints and a word's sum fits u32.
const MAX_PLAY_SCORE: u128 = 1_000_000;

fn most_one_play_scores(rs: &Ruleset, tiles: &TileSet, layout: &Layout) -> u128 {
    let rack = rs.rack_size as u128;
    let tile = tiles.tiles().iter().map(|t| t.score as u128).max().unwrap_or(0);
    let (rows, cols) = (layout.rows(), layout.cols());
    let squares = (0..rows).flat_map(|r| (0..cols).map(move |c| (r, c)));
    let letter = squares.clone().map(|(r, c)| layout.premium(r, c).letter.max(1) as u128).max().unwrap_or(1);
    let word = squares.map(|(r, c)| layout.premium(r, c).word.max(1) as u128).max().unwrap_or(1);
    let mut lane_word = 1u128;
    for down in [false, true] {
        let (lanes, len) = if down { (cols, rows) } else { (rows, cols) };
        for lane in 0..lanes {
            // the product of the rack_size largest word multipliers along the lane (they run 1..=4)
            let mut by_mult = [0usize; 5];
            for i in 0..len {
                let (r, c) = if down { (i, lane) } else { (lane, i) };
                by_mult[layout.premium(r, c).word.clamp(1, 4) as usize] += 1;
            }
            let (mut left, mut product) = (rs.rack_size as usize, 1u128);
            for m in (2..=4).rev() {
                let k = by_mult[m].min(left);
                product *= (m as u128).pow(k as u32);
                left -= k;
            }
            lane_word = lane_word.max(product);
        }
    }
    let face = rows.max(cols) as u128 * tile + rack * tile * (letter - 1);
    face * lane_word + rack * face * word + rs.bingo_bonus as u128
}

/// A checked ruleset with its parsed board and tile set.
#[derive(Clone, Debug)]
pub struct Rules {
    ruleset: Ruleset,
    tiles: TileSet,
    layout: Layout,
    hash: [u8; 32],
}

impl Rules {
    pub fn new(ruleset: Ruleset) -> Result<Rules> {
        let tiles = TileSet::parse(&ruleset.tiles)?;
        let layout = Layout::parse(&ruleset.board)?;
        let name_ok = (1..=40).contains(&ruleset.lexicon.name.len())
            && ruleset.lexicon.name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b));
        // at most 1000 tiles, so no game total can pass i32 (plays are bounded below)
        if !(1..=16).contains(&ruleset.rack_size)
            || (tiles.total() as usize) < 2 * ruleset.rack_size as usize + 1
            || tiles.total() > 1000
            || ruleset.bingo_bonus > 1000
            // 1 would make the end claimable on any turn
            || !(2..=64).contains(&ruleset.scoreless_limit)
            || !(-200..=200).contains(&ruleset.komi_halves)
            || !name_ok
        {
            return Err(Error::BadRuleset);
        }
        if most_one_play_scores(&ruleset, &tiles, &layout) > MAX_PLAY_SCORE {
            return Err(Error::BadRuleset);
        }
        let hash = ruleset.hash();
        Ok(Rules { ruleset, tiles, layout, hash })
    }

    pub fn decode(bytes: &[u8]) -> Result<Rules> {
        Rules::new(Ruleset::decode(bytes)?)
    }

    pub fn ruleset(&self) -> &Ruleset {
        &self.ruleset
    }
    pub fn tiles(&self) -> &TileSet {
        &self.tiles
    }
    pub fn layout(&self) -> &Layout {
        &self.layout
    }
    pub fn hash(&self) -> [u8; 32] {
        self.hash
    }
    pub fn rack_size(&self) -> u8 {
        self.ruleset.rack_size
    }
    /// A position from outside (a page, a stored game): `board` of this layout with empty squares or placed tiles of
    /// this set, a rack of at most a rack's worth of this set's tiles. The engine's movegen assumes this.
    pub fn check_position(&self, board: &[u8], rack: &[u8]) -> Result<()> {
        if board.len() != self.layout.area()
            || !board.iter().all(|&c| c == 0 || self.tiles.is_board_tile(c))
            || rack.len() > self.rack_size() as usize
            || !rack.iter().all(|&t| self.tiles.is_rack_tile(t))
        {
            return Err(Error::Malformed);
        }
        Ok(())
    }

    /// Whether a draw of `n` tiles from a bag of `bag` may take the second block (even luck's choice bit set): under
    /// `DrawRule::TwoBlock`, something drawn and at least 2n tiles in the bag; else the bit must be 0.
    pub fn may_choose(&self, n: usize, bag: usize) -> bool {
        self.ruleset.draw == DrawRule::TwoBlock && n > 0 && bag >= 2 * n
    }

    /// Whether an exchange of `n` tiles is allowed with `bag` tiles in the bag and `rack` on the rack.
    pub fn may_exchange(&self, n: usize, bag: usize, rack: usize) -> bool {
        n >= 1
            && n <= rack
            && bag >= 1
            && match self.ruleset.exchange {
                ExchangeRule::Standard | ExchangeRule::ReturnFirstWithinBag => n <= bag,
                ExchangeRule::ReturnFirst => true,
            }
    }
}
