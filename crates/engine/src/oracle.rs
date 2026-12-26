//! The static oracle: best static equity (score + leave, wolges movegen and a leave table) for luck accounting
//! (DESIGN §6b), and even luck's steering. The accounting is consensus once a module pinned by content hash carries
//! it (the luck-adjusted result's and review's accounting: DESIGN §4, §6b), so it is integer-only — scores and
//! millipoint equity, leaves i16 at 1/256 point, integer means — and seeded only by its caller (`game_luck`'s seed:
//! for consensus, the referee's deck-secret derivation under its own label). Boards, racks and bags must be codes of the ruleset's tile set
//! (`Rules::check_position` at a trust boundary; `game_luck` checks its transcript by replaying it): movegen indexes by
//! them.
use crate::LUCK_SAMPLES;
use rules::{Game, Move, Rules, TileSet, Transcript};
use std::sync::Arc;
use wolges::kwg::Node as _;
use wolges::{anagrams, game_config, klv, kwg, movegen};

struct Tables {
    rules: Arc<Rules>,
    config: game_config::GameConfig,
    kwg: kwg::Kwg<kwg::Node22>,
    leaves: Arc<klv::Klv<kwg::Node22>>,
    arm: anagrams::ArmTables,
}

/// A draw as accounting and steering value it.
struct Draw {
    seat: u8,
    /// The board the drawn rack first plays on (the luck board), or the board after the drawer's move while that
    /// hasn't been played.
    board: Vec<u8>,
    /// Whether `board` is the luck board.
    played: bool,
    keep: Vec<u8>,
    drawn: Vec<u8>,
    /// The bag's contents before the draw.
    bag: Vec<u8>,
}

/// Draw k's seed (k from 1, openings first) from a game's, as `game_luck` and steering take it.
pub fn draw_seed(seed: u64, k: u64) -> u64 {
    SplitMix(seed.wrapping_add(k.wrapping_mul(0x9e37_79b9_7f4a_7c15))).next()
}

fn draw_seeds(seed: u64, n: usize) -> Vec<u64> {
    (1..=n as u64).map(|k| draw_seed(seed, k)).collect()
}

/// One finished game of a head-to-head series, from player A's side, for the handicap suggestion (DESIGN §6b).
#[derive(Clone, Copy, Debug)]
pub struct SeriesGame {
    /// A's final margin, half points, komi and the handicap included (the referee's game outcome; `rules::Outcome::
    /// margin_halves` is seat 0's and holds no handicap: add it, from A's side, before passing it here).
    pub margin_halves: i64,
    /// The handicap the game gave B, half points (negative if A had it; the referee's Offer field is half points to
    /// the taker).
    pub handicap_halves: i64,
    /// A's luck less B's, millipoints (`game_luck` summed per seat, the pinned accounting).
    pub luck_milli: i64,
}

/// The handicap to suggest for B in the next game, half points (negative: for A): the mean luck-adjusted margin with
/// each game's handicap added back, shrunk toward 0 by n/(n+3) — so the sum over n + 3 — rounded toward 0 and capped
/// at ±`cap_halves`. Works from the first game (a quarter of its adjusted margin); integer-only, so both clients compute
/// the same number. Empty series: 0.
pub fn suggested_handicap(games: &[SeriesGame], cap_halves: i64) -> i64 {
    let sum: i128 = games
        .iter()
        .map(|g| (g.margin_halves as i128 + g.handicap_halves as i128) * 500 - g.luck_milli as i128)
        .sum();
    let milli = sum / (games.len() as i128 + 3);
    ((milli / 500).clamp(-(cap_halves.abs() as i128), cap_halves.abs() as i128)) as i64
}

/// What `Oracle::steer` needs for a game's next draw (`Oracle::steer_inputs`).
pub struct SteerInputs {
    /// The board after the mover's move.
    pub board: Vec<u8>,
    /// The mover's tiles kept.
    pub keep: Vec<u8>,
    /// Each seat's luck so far, as review will value it.
    pub balance: [i64; 2],
    /// The mover.
    pub seat: u8,
}

/// `tiles` in order (exchanges compare as multisets).
pub fn sorted(tiles: &[u8]) -> Vec<u8> {
    let mut v = tiles.to_vec();
    v.sort_unstable();
    v
}

/// The most distinct draws `Oracle::draw_luck` values one by one (every two-tile draw: at most 378 for 27 kinds, 373
/// from Standard's full bag).
pub const EXACT_DRAWS: u64 = 400;

/// Tables shared by every fork; a movegen of its own.
pub struct Oracle {
    t: Arc<Tables>,
    movegen: movegen::KurniaMoveGenerator,
}

/// A move with what wolges valued it at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Valued {
    pub mv: Move,
    /// An exchange's tiles (empty otherwise).
    pub exchanged: Vec<u8>,
    pub score: u32,
    /// Score + leave, millipoints.
    pub equity: i32,
}

#[derive(Debug)]
pub enum Error {
    /// The ruleset, or a transcript the rules refuse.
    Rules,
    Kwg,
    Klv,
}

impl Oracle {
    /// `kwg`: the game's word graph, trusted to be this client's `rules::build_kwg` of the ruleset's pinned word list;
    /// `leaves`: the leave table as `just leaves` writes it, uncompressed (see [`leave_table`]).
    /// `tables` builds wolges' anagram tables: the same moves, faster in batches, but more memory and setup — worth it
    /// for batches, not for one game in a page.
    pub fn new(rules: Arc<Rules>, kwg: &[u8], leaves: &[u8], tables: bool) -> Result<Oracle, Error> {
        let table = leave_table(leaves, rules.rack_size() as usize)?;
        let leaves = klv::Klv::from_bytes_alloc(&table).map_err(|_| Error::Klv)?;
        Oracle::build(rules, kwg, Arc::new(leaves), tables)
    }

    /// The same rules and leaves over another word graph (e.g. the one bots play from).
    pub fn with_kwg(&self, kwg: &[u8], tables: bool) -> Result<Oracle, Error> {
        Oracle::build(self.t.rules.clone(), kwg, self.t.leaves.clone(), tables)
    }

    fn build(rules: Arc<Rules>, kwg: &[u8], leaves: Arc<klv::Klv<kwg::Node22>>, tables: bool) -> Result<Oracle, Error> {
        let config = rules.game_config().map_err(|_| Error::Rules)?;
        let kwg = kwg::Kwg::from_bytes_alloc(kwg).map_err(|_| Error::Kwg)?;
        let arm = if tables {
            anagrams::ArmTables::build(&kwg, &config, false).map_err(|_| Error::Kwg)?
        } else {
            anagrams::ArmTables::None
        };
        let movegen = movegen::KurniaMoveGenerator::new(&config);
        Ok(Oracle { t: Arc::new(Tables { rules, config, kwg, leaves, arm }), movegen })
    }

    /// Another oracle on the same tables (for another thread).
    pub fn fork(&self) -> Oracle {
        Oracle { t: self.t.clone(), movegen: movegen::KurniaMoveGenerator::new(&self.t.config) }
    }

    pub fn rules(&self) -> &Arc<Rules> {
        &self.t.rules
    }

    fn generate(&mut self, board: &[u8], rack: &[u8], max_gen: usize) -> &[movegen::ValuedMove] {
        self.generate_with(board, rack, max_gen, movegen::PassPolicy::OnlyWhenForced)
    }

    fn generate_with(&mut self, board: &[u8], rack: &[u8], max_gen: usize, pass_policy: movegen::PassPolicy) -> &[movegen::ValuedMove] {
        let t = &*self.t;
        let snapshot = movegen::BoardSnapshot {
            board_tiles: board,
            game_config: &t.config,
            kwg: &t.kwg,
            anagrams: t.arm.anagrams(),
            rack_lengths: t.arm.rack_lengths(),
            klv: &t.leaves,
        };
        self.movegen.gen_moves_unfiltered(&movegen::GenMovesParams {
            board_snapshot: &snapshot,
            rack,
            max_gen,
            num_exchanges_by_this_player: 0,
            pass_policy,
            dynamic_leaves: None,
        });
        &self.movegen.plays
    }


    /// Whether the layout reads the same transposed (wolges then lists only across openings).
    pub fn config_symmetric(&self) -> bool {
        self.t.config.board_layout().is_symmetric()
    }

    /// The move as wolges lists it: on an empty board whose layout reads the same transposed (wolges'
    /// `BoardLayout::is_symmetric`), wolges generates only across openings, so a down opening is listed as its
    /// transpose (the same squares' premiums, the same score).
    fn listed_form(&self, board: &[u8], mv: &Move) -> Move {
        let symmetric = self.config_symmetric();
        match mv {
            Move::Place { down: true, row, col, tiles } if symmetric && board.iter().all(|&c| c == 0) => {
                Move::Place { down: false, row: *col, col: *row, tiles: tiles.clone() }
            }
            _ => mv.clone(),
        }
    }

    /// `mv`'s static equity and score as one of `rack`'s moves on `board` (`exchanged`: an exchange's tiles), passes
    /// included; None if it isn't one (not legal, or not in the oracle's words). The result carries `mv` as given (a
    /// down opening is looked up as its transpose). What review's equity loss reads.
    pub fn equity_of(&mut self, board: &[u8], rack: &[u8], mv: &Move, exchanged: &[u8]) -> Option<Valued> {
        let want = self.listed_form(board, mv);
        let tiles = sorted(exchanged);
        let found = self
            .generate_with(board, rack, usize::MAX, movegen::PassPolicy::AsACandidate)
            .iter()
            .map(valued)
            .find(|v| v.mv == want && (!matches!(want, Move::Exchange { .. }) || sorted(&v.exchanged) == tiles))?;
        Some(Valued { mv: mv.clone(), ..found })
    }

    /// The `n` best moves of `rack` on `board` by static equity, best first.
    pub fn top(&mut self, board: &[u8], rack: &[u8], n: usize) -> &[movegen::ValuedMove] {
        self.generate(board, rack, n)
    }

    /// V: the best static equity of `rack` on `board`, millipoints.
    pub fn value(&mut self, board: &[u8], rack: &[u8]) -> i32 {
        self.generate(board, rack, 1)[0].equity.raw()
    }

    /// Luck of a draw: V(keep + drawn) − the mean V over the draws of as many tiles the bag (`bag`, its contents at
    /// the moment, `drawn` included) could have given, on `board` (after the move). When the bag allows at most
    /// `EXACT_DRAWS` distinct draws (every draw of one or two tiles, and the late game's small bags), each is valued and
    /// weighed exactly; otherwise `samples` draws from `seed` (the caller's: see `game_luck`).
    /// Millipoints, rounded toward zero.
    pub fn draw_luck(&mut self, board: &[u8], keep: &[u8], drawn: &[u8], bag: &[u8], samples: u32, seed: u64) -> i64 {
        let n = drawn.len();
        if n == 0 || bag.len() < n {
            return 0;
        }
        let actual = self.value(board, &[keep, drawn].concat()) as i128;
        let (sum, weight) = self.draw_mean(board, keep, n, bag, samples, seed);
        ((actual * weight - sum) / weight) as i64
    }


    /// V(keep + a draw of `n` from `bag`) summed over the draws `draw_luck` weighs, with their total weight.
    fn draw_mean(&mut self, board: &[u8], keep: &[u8], n: usize, bag: &[u8], samples: u32, seed: u64) -> (i128, i128) {
        let rack = |extra: &[u8]| [keep, extra].concat();
        let mut counts = vec![0usize; self.t.rules.tiles().len() as usize];
        for &t in bag {
            if let Some(c) = counts.get_mut(t as usize) {
                *c += 1;
            }
        }
        let kinds: Vec<(u8, usize)> = (0..counts.len()).filter(|&t| counts[t] > 0).map(|t| (t as u8, counts[t])).collect();
        // distinct draws (multisets) of j tiles, for j up to n
        let mut distinct = vec![0u64; n + 1];
        distinct[0] = 1;
        for &(_, c) in &kinds {
            for j in (1..=n).rev() {
                distinct[j] = (1..=c.min(j)).fold(distinct[j], |a, k| a.saturating_add(distinct[j - k]));
            }
        }
        let (mut sum, mut weight) = (0i128, 0i128);
        if distinct[n] <= EXACT_DRAWS {
            // each draw weighed by its number of ways, Π C(count, taken)
            let mut stack = vec![(0usize, Vec::with_capacity(n), 1i128)];
            while let Some((at, draw, ways)) = stack.pop() {
                if draw.len() == n {
                    sum += ways * self.value(board, &rack(&draw)) as i128;
                    weight += ways;
                    continue;
                }
                let Some(&(t, c)) = kinds.get(at) else { continue };
                let mut more = draw.clone();
                let mut w = ways;
                stack.push((at + 1, draw, ways));
                for k in 1..=c.min(n - more.len()) {
                    more.push(t);
                    w = w * (c - k + 1) as i128 / k as i128;
                    stack.push((at + 1, more.clone(), w));
                }
            }
        } else {
            let mut sorted = bag.to_vec();
            sorted.sort_unstable();
            let mut rng = SplitMix(seed);
            for _ in 0..samples.max(1) {
                let mut pool = sorted.clone();
                for i in 0..n {
                    let j = i + (rng.next() % (pool.len() - i) as u64) as usize;
                    pool.swap(i, j);
                }
                sum += self.value(board, &rack(&pool[..n])) as i128;
                weight += 1;
            }
        }
        (sum, weight)
    }

    /// The luck of every draw of a game's transcript (DESIGN §6b), millipoints, with the drawing seat, in order: seat 0's
    /// opening rack (against the full set), seat 1's (against the set less seat 0's rack), then each turn's draw
    /// (against the bag's exact contents then): its `draw_luck` on the board its rack first plays on, the one after the
    /// opponent's next turn, which can't depend on the hidden draw (the current one if that turn hasn't come; PROBES.md
    /// "luck board"; a draw that empties the bag has one possible outcome, so no luck on any board). With open racks
    /// (DESIGN §11) the opponent sees the draw before that turn, so the premise fails: no luck-adjusted result there. No denial term:
    /// measured, half noise and no clear gain at three times the cost (PROBES.md "Denial bias"). Draw k, counting from
    /// 1, values its `draw_luck` with `samples` and seed `SplitMix(seed + k·0x9e3779b97f4a7c15).next()`. The rules
    /// replay the transcript (words unchecked: it was refereed already); it may stop short of the end (a forfeit, a claim or an agreement, or a
    /// game in progress).
    pub fn game_luck(&mut self, transcript: &Transcript, samples: u32, seed: u64) -> Result<Vec<(u8, i64)>, Error> {
        let draws = self.draws(transcript)?;
        let seeds = draw_seeds(seed, draws.len());
        let luck: Vec<i64> = (draws.iter().zip(&seeds))
            .map(|(d, &s)| self.draw_luck(&d.board, &d.keep, &d.drawn, &d.bag, samples, s))
            .collect();
        Ok(draws.iter().zip(luck).map(|(d, l)| (d.seat, l)).collect())
    }

    /// Even luck's settled balance (DESIGN §6b; page-side, not consensus): each seat's luck summed over the leading
    /// draws whose luck board has been played, valued exactly as `game_luck` values them (`samples`, `seed`: pass the
    /// game's luck seed and `LUCK_SAMPLES`, and the balance is the luck review will show), continuing `from` (a prior
    /// result for a prefix of this transcript: its sum and the draws it covers). Returns the sum and the draws covered.
    pub fn steering_finals(&mut self, transcript: &Transcript, samples: u32, seed: u64, from: ([i64; 2], usize)) -> Result<([i64; 2], usize), Error> {
        let draws = self.draws(transcript)?;
        let (mut sum, mut n) = from;
        if n > draws.len() {
            return Err(Error::Rules);
        }
        while let Some(d) = draws.get(n).filter(|d| d.played) {
            sum[d.seat as usize] += self.draw_luck(&d.board, &d.keep, &d.drawn, &d.bag, samples, draw_seed(seed, n as u64 + 1));
            n += 1;
        }
        Ok((sum, n))
    }

    /// Even luck's choice bit (PROBES.md "even luck", sign steering; page-side and unverified, so not consensus): whether
    /// the drawer takes `blocks[1]` (`bag[n..2n]`) rather than `blocks[0]` (`bag[0..n]`) — behind (`balance`, the
    /// drawer's running luck less the opponent's, below 0) the block with the higher V(keep + block) on `board` (after
    /// the drawer's move), ahead the lower, level (or equal values) block 0. Both blocks' luck has the same mean
    /// subtracted, so comparing their values is comparing their luck. Steering toward the balance instead of to it keeps
    /// both players' own luck near 0 and the high-luck draws (bingos, blanks) in the game.
    pub fn steer(&mut self, board: &[u8], keep: &[u8], blocks: [&[u8]; 2], balance: i64) -> bool {
        let n = blocks[0].len();
        if n == 0 || blocks[1].len() != n || balance == 0 {
            return false;
        }
        let v0 = self.value(board, &[keep, blocks[0]].concat());
        let v1 = self.value(board, &[keep, blocks[1]].concat());
        if balance < 0 { v1 > v0 } else { v1 < v0 }
    }

    /// What `steer` needs for the next draw of a game (a friend game's page, and `LocalGame::play_even`): the mover,
    /// playing `mv` (`exchanged`: an exchange's tiles) after `transcript` (both racks' history, as the referee exports
    /// it to the drawer's worker), with `blocks` (the bag's next two, in draw order). The balance is every past draw
    /// valued exactly as review will value it (`game_luck` with the game's luck `seed`, `LUCK_SAMPLES`): the settled
    /// ones by `steering_finals` (`finals` if the caller keeps them), the rest (the opponent's latest draw; seat 1's
    /// opening at the start) on the board this move leaves, which is their luck board. Refused unless the game is on,
    /// the move legal, both blocks come out of the bag together and the ruleset allows the choice.
    pub fn steer_inputs(
        &mut self,
        transcript: &Transcript,
        mv: &Move,
        exchanged: &[u8],
        blocks: [&[u8]; 2],
        seed: u64,
        finals: Option<([i64; 2], usize)>,
    ) -> Result<SteerInputs, Error> {
        let rules = self.t.rules.clone();
        let game = transcript.replay(rules.clone(), None, |_, _, _| {}).map_err(|_| Error::Rules)?;
        if game.ended().is_some() || transcript.stop.is_some() {
            return Err(Error::Rules);
        }
        let seat = game.to_move();
        let used: Vec<u8> = match mv {
            Move::Place { tiles, .. } => {
                rules::analyze(&rules, game.board(), mv).map_err(|_| Error::Rules)?;
                tiles.iter().filter(|&&c| c != 0).map(|&c| TileSet::rack_tile(c)).collect()
            }
            Move::Exchange { count } if exchanged.len() == *count as usize => exchanged.to_vec(),
            _ => return Err(Error::Rules),
        };
        let mut keep = game.rack(seat).to_vec();
        for t in &used {
            let i = keep.iter().position(|x| x == t).ok_or(Error::Rules)?;
            keep.remove(i);
        }
        let mut bag = bag_of(&game, &rules).ok_or(Error::Rules)?;
        if matches!(mv, Move::Exchange { .. }) && rules.ruleset().exchange.returns_first() {
            bag.extend_from_slice(exchanged);
        }
        let n = blocks[0].len();
        let mut rest = bag.clone();
        for t in blocks.concat() {
            let i = rest.iter().position(|&x| x == t).ok_or(Error::Rules)?;
            rest.remove(i);
        }
        if blocks[1].len() != n || n != used.len().min(bag.len()) || !rules.may_choose(n, bag.len()) {
            return Err(Error::Rules);
        }
        let mut board = game.board().to_vec();
        if let Move::Place { down, row, col, tiles } = mv {
            let cols = rules.layout().cols() as usize;
            for (i, &c) in tiles.iter().enumerate().filter(|(_, c)| **c != 0) {
                let (r, k) = if *down { (*row as usize + i, *col as usize) } else { (*row as usize, *col as usize + i) };
                board[r * cols + k] = c;
            }
        }
        let (mut balance, n) = match finals {
            Some(f) => f,
            None => self.steering_finals(transcript, LUCK_SAMPLES, seed, ([0, 0], 0))?,
        };
        let draws = self.draws(transcript)?;
        for (i, d) in draws.iter().enumerate().skip(n) {
            balance[d.seat as usize] += self.draw_luck(&board, &d.keep, &d.drawn, &d.bag, LUCK_SAMPLES, draw_seed(seed, i as u64 + 1));
        }
        Ok(SteerInputs { board, keep, balance, seat })
    }

    /// Even luck's choice bit for the next draw of a game: `steer` on `steer_inputs`' balance (the mover's less the
    /// opponent's).
    pub fn steer_next(
        &mut self,
        transcript: &Transcript,
        mv: &Move,
        exchanged: &[u8],
        blocks: [&[u8]; 2],
        seed: u64,
        finals: Option<([i64; 2], usize)>,
    ) -> Result<bool, Error> {
        let i = self.steer_inputs(transcript, mv, exchanged, blocks, seed, finals)?;
        let diff = i.balance[i.seat as usize] - i.balance[1 - i.seat as usize];
        Ok(self.steer(&i.board, &i.keep, blocks, diff))
    }

    /// Every draw of a transcript, openings first, with the bag before it and the boards it is valued on.
    fn draws(&self, transcript: &Transcript) -> Result<Vec<Draw>, Error> {
        let rules = self.t.rules.clone();
        let mut draws = Vec::new();
        // the board after each turn, and each draw's turn
        let mut boards: Vec<Vec<u8>> = Vec::new();
        let mut turn_of = Vec::new();
        let mut bad = false;
        transcript
            .replay(rules.clone(), None, |before, turn, after| {
                boards.push(after.board().to_vec());
                let seat = before.to_move();
                let mut keep = before.rack(seat).to_vec();
                let Some(mut bag) = bag_of(before, &rules) else {
                    bad = true;
                    return;
                };
                // a return-first exchange draws from the bag with its own tiles back in it
                if matches!(turn.mv, Move::Exchange { .. }) && rules.ruleset().exchange.returns_first() {
                    bag.extend_from_slice(&turn.returned);
                }
                let used: Vec<u8> = match &turn.mv {
                    Move::Place { tiles, .. } => {
                        tiles.iter().filter(|&&c| c != 0).map(|&c| TileSet::rack_tile(c)).collect()
                    }
                    _ => turn.returned.clone(),
                };
                for t in used {
                    match keep.iter().position(|&x| x == t) {
                        Some(i) => drop(keep.remove(i)),
                        None => bad = true,
                    }
                }
                if !turn.drawn.is_empty() {
                    turn_of.push(boards.len() - 1);
                    draws.push(Draw { seat, board: Vec::new(), played: false, keep, drawn: turn.drawn.clone(), bag });
                }
            })
            .map_err(|_| Error::Rules)?;
        if bad {
            return Err(Error::Rules);
        }
        // only now are the openings known to be racks of this set (the replay dealt them)
        let empty = vec![0u8; rules.layout().area()];
        let deck = rules.tiles().deck();
        let mut after_first = deck.clone();
        for &t in &transcript.opening[0] {
            if let Some(i) = after_first.iter().position(|&x| x == t) {
                after_first.remove(i);
            }
        }
        for (d, &t) in draws.iter_mut().zip(&turn_of) {
            d.played = t + 1 < boards.len();
            d.board = boards.get(t + 1).unwrap_or(&boards[t]).clone();
        }
        let opening = |seat: u8, bag: Vec<u8>, board: &[u8], played: bool| Draw {
            seat,
            board: board.to_vec(),
            played,
            keep: Vec::new(),
            drawn: transcript.opening[seat as usize].clone(),
            bag,
        };
        // seat 1 first plays after seat 0's first move
        let first = boards.first().unwrap_or(&empty);
        draws.splice(0..0, [opening(0, deck, &empty, true), opening(1, after_first, first, !boards.is_empty())]);
        Ok(draws)
    }
}

/// What a leave table `just leaves` writes starts with. The rest is not a wolges klv (a wolges reader refuses it).
pub const LEAVES_MAGIC: &[u8; 8] = b"rjleave2";

/// A klv (graph, u32 count, i16 values) with the values of leaves `rack_size − 1` tiles long dropped: what follows
/// `LEAVES_MAGIC` (`just leaves` writes it).
pub fn pack_leaves(klv: &[u8], rack_size: usize) -> Result<Vec<u8>, Error> {
    convert_leaves(klv, rack_size, true)
}

/// The klv `pack_leaves` came from, the dropped values 0.
fn unpack_leaves(packed: &[u8], rack_size: usize) -> Result<Vec<u8>, Error> {
    convert_leaves(packed, rack_size, false)
}

fn convert_leaves(from: &[u8], rack_size: usize, pack: bool) -> Result<Vec<u8>, Error> {
    let u32_at = |i: usize| from.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize);
    let graph_end = 4 + u32_at(0).ok_or(Error::Klv)?.checked_mul(4).ok_or(Error::Klv)?;
    let count = u32_at(graph_end).ok_or(Error::Klv)?;
    let values = from.get(graph_end + 4..).filter(|v| v.len() == 2 * count).ok_or(Error::Klv)?;
    let graph = kwg::Kwg::<kwg::Node22>::from_bytes_alloc(&from[4..graph_end]).map_err(|_| Error::Klv)?;
    // a damaged graph (an arc out of range, a list without an end, a loop) is refused before it is walked
    let nodes = (graph_end - 4) / 4;
    let in_range = (0..nodes).all(|p| (graph[p as i32].arc_index() as usize) < nodes);
    if nodes == 0 || !in_range || !graph[nodes as i32 - 1].is_end() || graph.count_words_alloc().is_err() {
        return Err(Error::Klv);
    }
    // each leave's length, in the graph's order (the values')
    fn lengths(graph: &kwg::Kwg<kwg::Node22>, mut p: i32, depth: usize, out: &mut Vec<usize>) {
        loop {
            let node = graph[p];
            if node.accepts() {
                out.push(depth);
            }
            if node.arc_index() != 0 {
                lengths(graph, node.arc_index(), depth + 1, out);
            }
            if node.is_end() {
                return;
            }
            p += 1;
        }
    }
    let mut lens = Vec::new();
    if graph[0].arc_index() != 0 {
        lengths(&graph, graph[0].arc_index(), 1, &mut lens);
    }
    let short = rack_size.saturating_sub(1);
    let mut out = from[..graph_end].to_vec();
    let mut kept = Vec::new();
    let mut next = values.chunks_exact(2);
    for &len in &lens {
        match (pack, len == short) {
            (true, true) => drop(next.next().ok_or(Error::Klv)?),
            (true, false) => kept.extend_from_slice(next.next().ok_or(Error::Klv)?),
            (false, true) => kept.extend_from_slice(&[0, 0]),
            (false, false) => kept.extend_from_slice(next.next().ok_or(Error::Klv)?),
        }
    }
    if next.next().is_some() {
        return Err(Error::Klv);
    }
    out.extend_from_slice(&((kept.len() / 2) as u32).to_le_bytes());
    out.extend_from_slice(&kept);
    Ok(out)
}

/// The leave table the engine plays with, as a wolges klv, from the file `just leaves` writes: `LEAVES_MAGIC`, then a
/// klv's leave graph (u32 node count, nodes; its longest leaves one tile short of a rack, racks of 3 or more), then a
/// u32 count and an i16 for each shorter leave in the graph's order: a residual, 1/256 point. Each leave of two or more
/// tiles is its residual plus the extrapolation v(t1…tn−1) + v(t2…tn) − v(t2…tn−1) (tiles in order; a leave the table
/// lacks counts 0, as in wolges); the longest leaves (81% of them) are the extrapolation alone, which plays as well as
/// the census's own values (PROBES.md "leaves"). Residuals sit near 0 and the longest leaves store nothing, so the
/// table gzips about 11× smaller than the census's klv.
pub fn leave_table(file: &[u8], rack_size: usize) -> Result<Vec<u8>, Error> {
    let klv = &unpack_leaves(file.strip_prefix(LEAVES_MAGIC).ok_or(Error::Klv)?, rack_size)?;
    klv::Klv::<kwg::Node22>::from_bytes_alloc(klv).map_err(|_| Error::Klv)?;
    // the leaves' graph (u32 node count, nodes), then the u32 value count and the values, which from_bytes_alloc
    // checked agree; i16 values here, where a klv2 has f32
    let u32_at = |i: usize| klv.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize);
    let graph_len = u32_at(0).ok_or(Error::Klv)? * 4;
    let values_at = 8 + graph_len;
    if klv.len() != values_at + 2 * u32_at(4 + graph_len).ok_or(Error::Klv)? {
        return Err(Error::Klv);
    }
    let graph = kwg::Kwg::<kwg::Node22>::from_bytes_alloc(&klv[4..4 + graph_len]).map_err(|_| Error::Klv)?;
    let counts = graph.count_words_alloc().map_err(|_| Error::Klv)?;
    let (root, n) = (graph[0].arc_index(), rack_size.saturating_sub(1));
    let mut out = klv.to_vec();
    if root == 0 || n < 2 {
        return Err(Error::Klv);
    }
    struct Walk<'a> {
        graph: &'a kwg::Kwg<kwg::Node22>,
        /// counts[p]: the leaves in the sibling list from p on, and below.
        counts: &'a [u32],
        root: i32,
        n: usize,
        /// The i16s: values up to n − 1 tiles (decoded), residuals from n on.
        values: &'a mut [u8],
        word: Vec<u8>,
        /// The value of each prefix of `word` (0 where it isn't a leave).
        path: Vec<i32>,
        /// The next leave's index: the graph's order is its values' (wolges' klv::read_leaves_alloc walks it alike).
        index: usize,
        /// Leaves of n tiles seen, whether there are longer ones, and whether a value overflowed (not a table
        /// `just leaves` wrote).
        short: usize,
        long: bool,
        overflow: bool,
    }
    impl Walk<'_> {
        fn value(&self, i: usize) -> i32 {
            i16::from_le_bytes([self.values[2 * i], self.values[2 * i + 1]]) as i32
        }

        /// Where `word` ends in the graph: the node of its last tile and its index as wolges counts it.
        fn find(&self, word: &[u8]) -> Option<(i32, usize)> {
            let (mut p, mut idx) = (self.root, 0usize);
            for (k, &t) in word.iter().enumerate() {
                if p == 0 {
                    return None;
                }
                idx += self.counts[p as usize] as usize;
                while self.graph[p].tile() != t {
                    if self.graph[p].is_end() {
                        return None;
                    }
                    p += 1;
                }
                idx -= self.counts[p as usize] as usize;
                if k + 1 == word.len() {
                    return Some((p, idx));
                }
                idx += self.graph[p].accepts() as usize;
                p = self.graph[p].arc_index();
            }
            None
        }

        fn walk(&mut self, mut p: i32) {
            loop {
                let node = self.graph[p];
                self.word.push(node.tile());
                self.path.push(if node.accepts() { self.value(self.index) } else { 0 });
                self.index += node.accepts() as usize;
                let below = node.arc_index();
                if below != 0 && self.word.len() + 1 == self.n {
                    self.short(below);
                } else if below != 0 {
                    self.walk(below);
                }
                self.path.pop();
                self.word.pop();
                if node.is_end() {
                    return;
                }
                p += 1;
            }
        }

        /// The leaves P+t, P = `word`, from the sibling list at `p`: v(P) + v(Q+t) − v(Q), Q = P less its first tile.
        fn short(&mut self, mut p: i32) {
            let v_p = self.path[self.n - 2];
            // Q's children (where Q+t is found) with the index before them, and v(Q)
            let (q_kids, q_base, v_q) = match (self.word.len() > 1).then(|| self.find(&self.word[1..])) {
                None => (self.root, 0, 0),
                Some(None) => (0, 0, 0),
                Some(Some((at, idx))) => {
                    let node = self.graph[at];
                    let v = if node.accepts() { self.value(idx) } else { 0 };
                    (node.arc_index(), idx + node.accepts() as usize, v)
                }
            };
            loop {
                let node = self.graph[p];
                if node.accepts() {
                    let mut c = q_kids;
                    while c != 0 && self.graph[c].tile() != node.tile() {
                        c = if self.graph[c].is_end() { 0 } else { c + 1 };
                    }
                    let v_qt = if c != 0 && self.graph[c].accepts() {
                        self.value(q_base + self.counts[q_kids as usize] as usize - self.counts[c as usize] as usize)
                    } else {
                        0
                    };
                    let v = i16::try_from(self.value(self.index) + v_p + v_qt - v_q).unwrap_or_else(|_| {
                        self.overflow = true;
                        0
                    });
                    self.values[2 * self.index..2 * self.index + 2].copy_from_slice(&v.to_le_bytes());
                    self.index += 1;
                    self.short += 1;
                }
                if node.arc_index() != 0 {
                    // longer leaves: a later pass's (or, past the last, a table for a bigger rack)
                    self.long = true;
                    self.index += self.counts[node.arc_index() as usize] as usize;
                }
                if node.is_end() {
                    return;
                }
                p += 1;
            }
        }
    }
    // leaves of 2, 3, … n tiles in turn, each from the shorter ones decoded before it
    for m in 2..=n {
        let mut w = Walk {
            graph: &graph,
            counts: &counts,
            root,
            n: m,
            values: &mut out[values_at..],
            word: Vec::with_capacity(m),
            path: Vec::with_capacity(m),
            index: 0,
            short: 0,
            long: false,
            overflow: false,
        };
        w.walk(root);
        // a table for another rack size would come out wrong without a sound
        if w.short == 0 || (m == n && w.long) || w.overflow {
            return Err(Error::Klv);
        }
    }
    Ok(out)
}

/// The bag's contents (every tile on no rack and not on the board).
fn bag_of(game: &Game, rules: &Rules) -> Option<Vec<u8>> {
    let mut counts = rules.tiles().counts();
    let racks = [game.rack(0), game.rack(1)];
    for t in game.board().iter().filter(|&&c| c != 0).map(|&c| TileSet::rack_tile(c)).chain(racks.concat()) {
        let c = counts.get_mut(t as usize)?;
        *c = c.checked_sub(1)?;
    }
    Some(counts.iter().enumerate().flat_map(|(t, &n)| std::iter::repeat_n(t as u8, n as usize)).collect())
}

pub fn valued(vm: &movegen::ValuedMove) -> Valued {
    let (exchanged, score) = match &vm.play {
        movegen::Play::Exchange { tiles } => (tiles.to_vec(), 0),
        movegen::Play::Place { score, .. } => (Vec::new(), (*score / wolges::equity::SCALE) as u32),
    };
    Valued { mv: Move::from_play(&vm.play), exchanged, score, equity: vm.equity.raw() }
}

/// splitmix64: the oracle's only randomness, fixed so every client samples alike.
pub struct SplitMix(pub u64);

impl SplitMix {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Uniform in [0, 1).
    pub fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
}

