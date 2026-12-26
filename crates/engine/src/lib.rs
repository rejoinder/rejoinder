//! Bots (DESIGN §9, §14): a static-equity bot, a softmax bot sampling the top N moves at temperature τ, and the weak
//! rungs' Limited bot (findability limits on a smaller vocabulary), on the oracle's movegen and leave table. Native and
//! wasm (`wasm` module, wasm-bindgen).
use rules::Rules;
use std::sync::Arc;

pub use local::LocalGame;
pub use oracle::{Error, Oracle, SplitMix as Rng, Valued};

/// The luck samples K of a draw the bag allows more than `oracle::EXACT_DRAWS` ways (PROBES.md: luck at K = 128).
pub const LUCK_SAMPLES: u32 = 128;

/// Separates the luck sampler's seed from what it derives from (a local game's deal seed, a human game's key).
const LUCK_DOMAIN: u64 = 0x6c75_636b_2f72_6a64;

/// The luck sampler's seed from a local game's seed.
pub fn luck_seed(seed: u64) -> u64 {
    Rng(seed ^ LUCK_DOMAIN).next()
}

/// The luck sampler's seed for a human game: `luck_seed` of the first 8 bytes of a 32-byte key both clients know. One
/// key per game for every use of its luck (the result line, review and the luck-adjusted result alike, or they could
/// disagree on a close game): the referee's derivation from the deck secret under its own label.
pub fn luck_seed_of(key: &[u8; 32]) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&key[..8]);
    luck_seed(u64::from_le_bytes(b))
}

/// The canonical word list (`LexiconForm::List`'s text, so its SHA-256 is the list's) of a word graph whose SHA-256 is
/// `pin`, its structure checked.
pub fn graph_list(tiles: &rules::TileSet, graph: &[u8], pin: &[u8; 32]) -> Result<Vec<u8>, rules::Error> {
    let mut out = Vec::new();
    for w in rules::Lexicon::graph(graph, tiles, pin)?.words()? {
        for &t in &w {
            out.extend_from_slice(tiles.board_label(t).as_bytes());
        }
        out.push(b'\n');
    }
    Ok(out)
}

#[cfg(all(target_arch = "wasm32", feature = "abi"))]
mod abi;
pub mod accounting;
mod local;
pub mod oracle;
pub mod puzzle;
#[cfg(all(target_arch = "wasm32", feature = "bindgen"))]
mod wasm;

/// A bot's move, and what its sampling expected: the luck of its own draw from the softmax is
/// `chosen.equity − expected` (DESIGN §6b subtracts it from bot games' accounting).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub chosen: Valued,
    /// Mean static equity over the moves it sampled from, weighted by their probabilities, millipoints.
    pub expected: i32,
}

/// What a Limited bot can play this turn: its capped placements best first in its ranking with the lines each lies along,
/// its best exchange, a pass.
struct LimitedField {
    ranked: Vec<(Valued, [usize; 2])>,
    exchange: Option<Valued>,
    pass: Valued,
    lines: usize,
    greedy: bool,
}

impl LimitedField {
    /// One turn's choice: it scans each line with probability `lines` ‰ (and skips the bingo search with probability
    /// `skip_bingo` ‰); finding no placement on them, it scans the others in a random order until one turns up; it
    /// takes the best placement found, exchanging only where a full search would (its ranking prefers its best exchange
    /// to its best capped placement anywhere — an exchange it judges against what it didn't find too would make it
    /// exchange far more often than strong players do); with no placement at all, the exchange, else a pass.
    fn pick(&self, rng: &mut Rng, lines: u16, skip_bingo: u16, full: usize) -> &Valued {
        let skip = rng.unit() * 1000.0 < skip_bingo as f64;
        let mut scanned: Vec<bool> = (0..self.lines).map(|_| rng.unit() * 1000.0 < lines as f64).collect();
        let eligible = |m: &Valued| !(skip && m.mv.placed() == full);
        let findable = |scanned: &[bool]| self.ranked.iter().find(|(m, ls)| eligible(m) && (scanned[ls[0]] || scanned[ls[1]]));
        let mut found = findable(&scanned);
        if found.is_none() && self.ranked.iter().any(|(m, _)| eligible(m)) {
            // the rest of the lines in a random order, until a placement turns up
            let mut order: Vec<usize> = (0..self.lines).filter(|&l| !scanned[l]).collect();
            while found.is_none() && !order.is_empty() {
                let k = (rng.next() % order.len() as u64) as usize;
                scanned[order.swap_remove(k)] = true;
                found = findable(&scanned);
            }
        }
        let rank = |m: &Valued| if self.greedy { m.score as i64 * 1000 } else { m.equity as i64 };
        // where a found placement exists so does the best eligible one, ranked first
        let best = self.ranked.iter().find(|(m, _)| eligible(m)).map(|(m, _)| m);
        match (found.map(|(m, _)| m), &self.exchange, best) {
            (Some(_), Some(x), Some(b)) if rank(x) > rank(b) => x,
            (Some(m), _, _) => m,
            (None, Some(x), _) => x,
            (None, None, _) => &self.pass,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Bot {
    /// The best move by static equity (score + leave).
    Static,
    /// A move from the `top` best by static equity, with probability ∝ exp((equity − best) / tau), equity in points.
    Softmax { tau: f64, top: usize },
    /// A weak rung (DESIGN §14: findability limits on top of a vocabulary, its own bots' graph): the best move by
    /// static equity (or score: `greedy`) among those it "finds" this turn — main words of at most `max_word` letters,
    /// no full-rack play in a turn it skips the bingo search (probability `skip_bingo` ‰), placements only along the
    /// lines it scans (each row and column independently, probability `lines` ‰; an opening on a transpose-symmetric
    /// board along its row or its column), scanning on in a random order when those hold none; an exchange only where a
    /// full search would (its ranking prefers its best exchange to its best capped placement anywhere), or with no
    /// placement at all (else a pass); `greedy`: ranking by score alone (no rack management). Its randomness is
    /// sampling luck like a softmax bot's (`Choice::expected`, a deterministic 256-run mean).
    Limited { max_word: u8, skip_bingo: u16, lines: u16, greedy: bool },
}

impl Bot {
    /// "static", "softmaxTAU" / "softmaxTAU/TOP", or "limitedLEN/SKIP/LINES[g]" (‰; g: greedy). TOP defaults to 200, the board
    /// study's ladder. The τ fitted to human moves (research/harness/tau) assumed sampling over every move: give a TOP
    /// above any move count for it.
    pub fn parse(s: &str) -> Option<Bot> {
        if s == "static" {
            return Some(Bot::Static);
        }
        if let Some(rest) = s.strip_prefix("limited") {
            let (rest, greedy) = match rest.strip_suffix('g') {
                Some(r) => (r, true),
                None => (rest, false),
            };
            let mut it = rest.split('/').map(|x| x.parse::<u16>().ok());
            let (len, skip, lines) = (it.next()??, it.next()??, it.next()??);
            return (it.next().is_none() && (2..=64).contains(&len) && skip <= 1000 && (1..=1000).contains(&lines))
                .then_some(Bot::Limited { max_word: len as u8, skip_bingo: skip, lines, greedy });
        }
        let rest = s.strip_prefix("softmax")?;
        let (tau, top) = match rest.split_once('/') {
            Some((t, n)) => (t.parse().ok()?, n.parse().ok()?),
            None => (rest.parse().ok()?, 200),
        };
        (tau > 0.0 && top > 0).then_some(Bot::Softmax { tau, top })
    }
}

pub struct Engine {
    /// The game's word graph: luck, review.
    oracle: Oracle,
    /// The graph bots and Duplicate's master moves play from when it differs (DESIGN §3: well-attested words of ≤5
    /// letters, no vulgar ones).
    bots: Option<Oracle>,
}

impl Engine {
    /// `bot_kwg`: the graph bots play from, if not `kwg`; `tables`: see [`Oracle::new`] (on for batches of games,
    /// off for one game in a page).
    pub fn new(rules: Arc<Rules>, kwg: &[u8], bot_kwg: Option<&[u8]>, leaves: &[u8], tables: bool) -> Result<Engine, Error> {
        let oracle = Oracle::new(rules, kwg, leaves, tables)?;
        let bots = bot_kwg.map(|k| oracle.with_kwg(k, tables)).transpose()?;
        Ok(Engine { oracle, bots })
    }

    /// Another engine on the same tables (for another thread).
    pub fn fork(&self) -> Engine {
        Engine { oracle: self.oracle.fork(), bots: self.bots.as_ref().map(Oracle::fork) }
    }

    pub fn rules(&self) -> &Arc<Rules> {
        self.oracle.rules()
    }

    /// The static oracle over the game's graph (luck accounting, review).
    pub fn oracle(&mut self) -> &mut Oracle {
        &mut self.oracle
    }

    /// The static oracle over the bots' graph (the game's when none was given).
    pub fn bots(&mut self) -> &mut Oracle {
        self.bots.as_mut().unwrap_or(&mut self.oracle)
    }

    /// The bots' moves of `rack` on `board`, best first, with each one's probability under `bot` and the
    /// probability-weighted mean equity (millipoints).
    fn field(&mut self, board: &[u8], rack: &[u8], bot: Bot) -> (Vec<Valued>, Vec<f64>, i32) {
        let (n, tau) = match bot {
            Bot::Static | Bot::Limited { .. } => (1, 1.0),
            Bot::Softmax { tau, top } => (top, tau),
        };
        let plays = self.bots().top(board, rack, n);
        let best = plays[0].equity.as_f64();
        let w: Vec<f64> = plays.iter().map(|p| ((p.equity.as_f64() - best) / tau).exp()).collect();
        let total: f64 = w.iter().sum();
        let p: Vec<f64> = w.iter().map(|x| x / total).collect();
        let expected = plays.iter().zip(&p).map(|(m, pi)| m.equity.raw() as f64 * pi).sum::<f64>() as i32;
        (plays.iter().map(oracle::valued).collect(), p, expected)
    }

    /// A move of `rack` on `board` (codes of the ruleset's tile set) for `bot`.
    pub fn choose(&mut self, board: &[u8], rack: &[u8], bot: Bot, rng: &mut Rng) -> Choice {
        if let Bot::Limited { max_word, skip_bingo, lines, greedy } = bot {
            let field = self.limited(board, rack, max_word, greedy);
            let chosen = field.pick(rng, lines, skip_bingo, self.oracle.rules().rack_size() as usize).clone();
            let expected = self.limited_expected(&field, board, rack, lines, skip_bingo);
            return Choice { chosen, expected };
        }
        let (moves, p, expected) = self.field(board, rack, bot);
        let mut x = rng.unit();
        let mut pick = 0;
        for (i, pi) in p.iter().enumerate() {
            pick = i;
            if x < *pi {
                break;
            }
            x -= pi;
        }
        Choice { chosen: moves[pick].clone(), expected }
    }

    /// A Limited bot's field this turn (DESIGN §9's findability limits; see `LimitedField::pick`).
    fn limited(&mut self, board: &[u8], rack: &[u8], max_word: u8, greedy: bool) -> LimitedField {
        let layout = self.oracle.rules().layout();
        let (rows, cols) = (layout.rows() as usize, layout.cols() as usize);
        // wolges lists only across openings where the layout reads the same transposed: such an opening lies along
        // its row and, as its down twin, along the column of the same number
        let twin = board.iter().all(|&c| c == 0) && self.oracle.config_symmetric();
        let mut all: Vec<Valued> = self.bots().top(board, rack, usize::MAX).iter().map(oracle::valued).collect();
        if greedy {
            // stable: equal scores keep equity order
            all.sort_by_key(|m| core::cmp::Reverse(m.score));
        }
        let ranked: Vec<(Valued, [usize; 2])> = all
            .iter()
            .filter_map(|m| match &m.mv {
                rules::Move::Place { down, row, col, tiles } if tiles.len() <= max_word as usize => {
                    let line = if *down { rows + *col as usize } else { *row as usize };
                    let other = if twin && !*down { rows + *row as usize } else { line };
                    Some((m.clone(), [line, other]))
                }
                _ => None,
            })
            .collect();
        let exchange = all.iter().find(|m| matches!(m.mv, rules::Move::Exchange { .. })).cloned();
        let pass = self.bots().equity_of(board, rack, &rules::Move::Pass, &[]).unwrap_or_else(|| all[0].clone());
        LimitedField { ranked, exchange, pass, lines: rows + cols, greedy }
    }

    /// The equity a Limited bot's own randomness expects, millipoints: the mean over 256 runs of `pick` from a seed
    /// derived from the position (so a turn's value is the same each time it is recomputed).
    fn limited_expected(&self, field: &LimitedField, board: &[u8], rack: &[u8], lines: u16, skip_bingo: u16) -> i32 {
        let full = self.oracle.rules().rack_size() as usize;
        // FNV-1a of the position
        let seed = board.iter().chain([&0xffu8]).chain(rack).fold(0xcbf2_9ce4_8422_2325u64, |h, &b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3));
        let mut rng = Rng(seed);
        let runs = 256;
        let sum: i64 = (0..runs).map(|_| field.pick(&mut rng, lines, skip_bingo, full).equity as i64).sum();
        (sum / runs) as i32
    }

    /// The luck of a bot's own sampling on a past turn: the equity of the move it played (`mv`, `exchanged` for an
    /// exchange) less what its sampling expects, both with the data loaded now. None if the move isn't legal there.
    pub fn sampling_luck(&mut self, board: &[u8], rack: &[u8], bot: Bot, mv: &rules::Move, exchanged: &[u8]) -> Option<i64> {
        if let Bot::Limited { max_word, skip_bingo, lines, greedy } = bot {
            let field = self.limited(board, rack, max_word, greedy);
            let expected = self.limited_expected(&field, board, rack, lines, skip_bingo);
            let sorted = oracle::sorted(exchanged);
            let played = self.bots().equity_of(board, rack, mv, &sorted)?;
            return Some(played.equity as i64 - expected as i64);
        }
        let (_, _, expected) = self.field(board, rack, bot);
        let sorted = oracle::sorted(exchanged);
        let all = self.bots().top(board, rack, usize::MAX);
        let m = all.iter().map(oracle::valued).find(|m| m.mv == *mv && oracle::sorted(&m.exchanged) == sorted)?;
        Some(m.equity as i64 - expected as i64)
    }
}
