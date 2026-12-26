//! wasm-bindgen surface for page workers: bots on any position, local (bot) games, luck of any finished game's
//! transcript, and building a word graph (human games' previews are the referee's). The bots, previews and local games
//! are not consensus; human games' luck (`Bots.game_luck`) is, so DESIGN §4/§6b want it from a module pinned by hash
//! with its leaves (the leave table's hash checked before use, which nothing here does yet) — not this build, which is
//! always the latest. Until then a finished game's luck can change when the engine or the leaves change.
use crate::{Bot, Choice, Engine, LUCK_SAMPLES, LocalGame, Rng, Valued};
use rules::{Lexicon, Move, Rules, TileSet, Transcript};
use std::sync::Arc;
use wasm_bindgen::prelude::*;

fn js<E: core::fmt::Debug>(what: &str) -> impl Fn(E) -> JsError + '_ {
    move |e| JsError::new(&format!("{what}: {e:?}"))
}

/// A refusal by the rules reaches JS as its number (`rules::Error`, stable), so the UI can explain it.
fn refusal(e: rules::Error) -> JsValue {
    JsValue::from(e as u8)
}

/// A bot's move: as the referee encodes it, the tiles an exchange returns, its score, static equity and the
/// equity its sampling expected (millipoints).
#[wasm_bindgen(getter_with_clone)]
pub struct Chosen {
    pub encoded: Vec<u8>,
    pub exchanged: Vec<u8>,
    pub score: u32,
    pub equity: i32,
    pub expected: i32,
}

impl From<Choice> for Chosen {
    fn from(c: Choice) -> Chosen {
        Chosen {
            encoded: c.chosen.mv.encode(),
            exchanged: c.chosen.exchanged,
            score: c.chosen.score,
            equity: c.chosen.equity,
            expected: c.expected,
        }
    }
}

/// Each draw's luck (see `oracle::Oracle::game_luck`): drawing seat and millipoints. `Local.luck` also gives each
/// seat's summed bot sampling luck (`sampling`, millipoints; 0 for a human seat).
#[wasm_bindgen(getter_with_clone)]
pub struct Luck {
    pub seats: Vec<u8>,
    pub millipoints: Vec<f64>,
    pub sampling: Vec<f64>,
}

fn luck(engine: &mut Engine, t: &Transcript, seed: u64) -> Result<Luck, JsError> {
    let draws = engine.oracle().game_luck(t, LUCK_SAMPLES, seed).map_err(js("luck"))?;
    Ok(Luck {
        seats: draws.iter().map(|d| d.0).collect(),
        millipoints: draws.iter().map(|d| d.1 as f64).collect(),
        sampling: vec![0.0, 0.0],
    })
}

fn parse_bot(bot: &str) -> Result<Bot, JsError> {
    Bot::parse(bot).ok_or_else(|| JsError::new("bot: static, softmaxTAU[/TOP] or limitedLEN/SKIP/LINES[g]"))
}

#[wasm_bindgen]
pub struct Bots {
    engine: Engine,
    /// Even luck in friend games: per game (its luck key) the transcript and the settled draws' values `steer` last
    /// saw, the most recent few games kept.
    steer_cache: Vec<([u8; 32], Transcript, ([i64; 2], usize))>,
}

#[wasm_bindgen]
impl Bots {
    /// `ruleset`: its canonical encoding; `kwg`: this client's `build_kwg` of its word list; `bot_kwg`: the build of
    /// the bots' words (DESIGN §3), if not `kwg`; `leaves`: the leave table `just leaves` writes, uncompressed.
    #[wasm_bindgen(constructor)]
    pub fn new(ruleset: &[u8], kwg: &[u8], bot_kwg: Option<Vec<u8>>, leaves: &[u8]) -> Result<Bots, JsError> {
        let rules = Rules::decode(ruleset).map_err(js("ruleset"))?;
        Ok(Bots { engine: Engine::new(Arc::new(rules), kwg, bot_kwg.as_deref(), leaves, false).map_err(js("tables"))?, steer_cache: Vec::new() })
    }

    /// For review and hints (DESIGN §3): the best static move overall, then the best from the bots' words.
    pub fn best(&mut self, board: &[u8], rack: &[u8]) -> Result<Vec<Chosen>, JsError> {
        self.engine.rules().check_position(board, rack).map_err(js("position"))?;
        let best = |o: &mut crate::Oracle| -> Chosen {
            let v: Valued = crate::oracle::valued(&o.top(board, rack, 1)[0]);
            Choice { expected: v.equity, chosen: v }.into()
        };
        let overall = best(self.engine.oracle());
        Ok(vec![overall, best(self.engine.bots())])
    }

    /// Even luck's choice bit for a friend game's next draw (DESIGN §6b; page-side, unverified): whether the mover,
    /// playing `mv` (a `rules::Move`; `exchanged`: an exchange's tiles) after `transcript` (both racks' history as the
    /// referee exports it to the drawer's worker), takes `block1` (`bag[n..2n]`) rather than `block0` (`bag[0..n]`),
    /// both in draw order; `key`: the game's luck key (the same 32 bytes `game_luck` takes, so steering balances the
    /// luck review will show). The settled draws' values are kept between calls for the same game. Throws unless the
    /// move is legal, both blocks come out of the bag and the ruleset allows the choice.
    pub fn steer(&mut self, transcript: &[u8], mv: &[u8], exchanged: &[u8], block0: &[u8], block1: &[u8], key: &[u8]) -> Result<bool, JsValue> {
        let t = Transcript::decode(transcript).map_err(refusal)?;
        let mv = Move::decode(mv).map_err(refusal)?;
        let key: [u8; 32] = key.try_into().map_err(|_| JsError::new("key: 32 bytes"))?;
        let seed = crate::luck_seed_of(&key);
        // the settled values carry over while the game (key, openings, earlier turns) is the same
        let at = self.steer_cache.iter().position(|(k, _, _)| *k == key);
        let from = match at.map(|i| &self.steer_cache[i]) {
            Some((_, prior, finals)) if prior.opening == t.opening && t.turns.starts_with(&prior.turns) => *finals,
            _ => ([0, 0], 0),
        };
        let finals = self.engine.oracle().steering_finals(&t, crate::LUCK_SAMPLES, seed, from).map_err(js("steer"))?;
        // kept before steering, so a call that can't steer (a warm-up) still settles the balance ahead
        if let Some(i) = at {
            self.steer_cache.remove(i);
        }
        self.steer_cache.insert(0, (key, t.clone(), finals));
        self.steer_cache.truncate(STEER_GAMES);
        Ok(self.engine.oracle().steer_next(&t, &mv, exchanged, [block0, block1], seed, Some(finals)).map_err(js("steer"))?)
    }

    /// For review's equity loss: a played move (as the referee encodes it; `exchanged`: an exchange's tiles) valued
    /// as one of `rack`'s moves on `board` over the whole list, a down opening found as its transpose where wolges lists
    /// only across ones; undefined if it isn't one.
    pub fn equity_of(&mut self, board: &[u8], rack: &[u8], mv: &[u8], exchanged: &[u8]) -> Result<Option<Chosen>, JsError> {
        self.engine.rules().check_position(board, rack).map_err(js("position"))?;
        let mv = Move::decode(mv).map_err(js("move"))?;
        Ok(self.engine.oracle().equity_of(board, rack, &mv, exchanged).map(|v| Choice { expected: v.equity, chosen: v }.into()))
    }

    /// `bot`: "static", "softmaxTAU[/TOP]" or "limitedLEN/SKIP/LINES[g]" (a weak rung, `engine::Bot::Limited`); `board`:
    /// row-major board codes; `rack`: rack codes.
    pub fn choose(&mut self, bot: &str, board: &[u8], rack: &[u8], seed: u64) -> Result<Chosen, JsError> {
        let bot = parse_bot(bot)?;
        self.engine.rules().check_position(board, rack).map_err(js("position"))?;
        Ok(self.engine.choose(board, rack, bot, &mut Rng(seed)).into())
    }

    /// Each draw's luck in a game's transcript (`rules::Transcript` encoding, as the referee exports it at the end),
    /// sampled from a 32-byte key (`engine::luck_seed_of`).
    pub fn game_luck(&mut self, transcript: &[u8], key: &[u8]) -> Result<Luck, JsValue> {
        let t = Transcript::decode(transcript).map_err(refusal)?;
        let key: &[u8; 32] = key.try_into().map_err(|_| JsError::new("key: 32 bytes"))?;
        Ok(luck(&mut self.engine, &t, crate::luck_seed_of(key))?)
    }
}

/// The live preview of tiles being placed: the canonical move (as the referee encodes it), its score with the
/// full-rack bonus, and its words (main word first): tiles, first square, direction, score, validity.
#[wasm_bindgen(getter_with_clone)]
pub struct Preview {
    pub encoded: Vec<u8>,
    pub score: u32,
    pub bonus: u32,
    /// Each word as a length byte then its board codes.
    pub words: Vec<u8>,
    pub word_rows: Vec<u8>,
    pub word_cols: Vec<u8>,
    pub word_down: Vec<u8>,
    pub word_scores: Vec<u32>,
    pub word_valid: Vec<u8>,
}

/// Throws the refusal's number (see `refusal`) when the placement itself is illegal.
fn preview(rules: &Rules, lexicon: &Lexicon, board: &[u8], squares: &[u8]) -> Result<Preview, JsValue> {
    rules.check_position(board, &[]).map_err(refusal)?;
    if squares.len() % 3 != 0 {
        return Err(refusal(rules::Error::Malformed));
    }
    let sq: Vec<(u8, u8, u8)> = squares.chunks_exact(3).map(|c| (c[0], c[1], c[2])).collect();
    let (mv, a, valid) = rules::preview(rules, lexicon, board, &sq).map_err(refusal)?;
    let mut words = Vec::new();
    for w in &a.words {
        words.push(w.tiles.len() as u8);
        words.extend_from_slice(&w.tiles);
    }
    Ok(Preview {
        encoded: mv.encode(),
        score: a.score,
        bonus: a.bonus,
        words,
        word_rows: a.words.iter().map(|w| w.row).collect(),
        word_cols: a.words.iter().map(|w| w.col).collect(),
        word_down: a.words.iter().map(|w| w.down as u8).collect(),
        word_scores: a.words.iter().map(|w| w.score).collect(),
        word_valid: valid.iter().map(|&v| v as u8).collect(),
    })
}

/// A local game (a human against a bot, or two bots): the rules, a bag fixed by the seed, the transcript.
#[wasm_bindgen]
pub struct Local {
    engine: Engine,
    lexicon: Lexicon<'static>,
    game: LocalGame,
    /// Each seat's bot spec ("" for a human) and the parsed bot.
    seats: [String; 2],
    bots: [Option<Bot>; 2],
}

const RECORD_VERSION: u8 = 1;

/// A local game's record (see `Local::record`).
struct Record {
    ruleset: [u8; 32],
    seed: u64,
    seats: [String; 2],
    transcript: Transcript,
}

impl Record {
    fn decode(record: &[u8]) -> Result<Record, JsValue> {
        let mut r = rules::codec::Reader(record);
        let bad = || refusal(rules::Error::Malformed);
        let version = r.u8().map_err(refusal)?;
        if version != RECORD_VERSION {
            return Err(bad());
        }
        let ruleset = r.arr().map_err(refusal)?;
        let seed = u64::from_le_bytes(r.arr().map_err(refusal)?);
        let mut seat = || -> Result<String, JsValue> {
            String::from_utf8(r.bytes(32).map_err(refusal)?.to_vec()).map_err(|_| bad())
        };
        let seats = [seat()?, seat()?];
        Ok(Record { ruleset, seed, seats, transcript: Transcript::decode(r.0).map_err(refusal)? })
    }
}

#[wasm_bindgen]
impl Local {
    /// `lexicon`: the ruleset's lexicon in its form (the word graph, or a list), as fetched and checked against its hash:
    /// it judges the human's words. `kwg`: this client's `build_kwg` of its words (bots and luck read it, and it isn't
    /// checked: build it here, never take one from elsewhere). Under even luck (`DrawRule::TwoBlock`) the page steers
    /// both seats' draws.
    /// Bots play from `bot_kwg` when given (the build of the bots' vocabulary, DESIGN §3, or of a weak rung's, §14),
    /// else from `kwg`. `seats`: each seat's bot ("static", "softmaxTAU[/TOP]", "limitedLEN/SKIP/LINES[g]") or "" for a
    /// human. A new game; `restore` continues one from its `record()`.
    #[wasm_bindgen(constructor)]
    pub fn new(
        ruleset: &[u8],
        lexicon: Vec<u8>,
        kwg: &[u8],
        bot_kwg: Option<Vec<u8>>,
        leaves: &[u8],
        seats: Vec<String>,
        seed: u64,
    ) -> Result<Local, JsValue> {
        let [a, b]: [String; 2] = seats.try_into().map_err(|_| JsError::new("seats: two"))?;
        Local::make(ruleset, lexicon, kwg, bot_kwg.as_deref(), leaves, [a, b], seed, None)
    }

    /// The game a `record()` describes, with words re-checked and every draw matched to the seed's bag. Throws a
    /// rules number if it can't be: 2 when the record belongs to another ruleset; 9 or 11 when its draws aren't the
    /// seed's (a tile the rack can't hold, or a different draw). Bots continue, and luck is valued, with the data
    /// loaded now (the engine is always the latest; DESIGN §4).
    pub fn restore(
        ruleset: &[u8],
        lexicon: Vec<u8>,
        kwg: &[u8],
        bot_kwg: Option<Vec<u8>>,
        leaves: &[u8],
        record: &[u8],
    ) -> Result<Local, JsValue> {
        let r = Record::decode(record)?;
        if Rules::decode(ruleset).map_err(refusal)?.hash() != r.ruleset {
            return Err(refusal(rules::Error::BadRuleset));
        }
        Local::make(ruleset, lexicon, kwg, bot_kwg.as_deref(), leaves, r.seats, r.seed, Some(&r.transcript))
    }

    #[allow(clippy::too_many_arguments)]
    fn make(
        ruleset: &[u8],
        lexicon: Vec<u8>,
        kwg: &[u8],
        bot_kwg: Option<&[u8]>,
        leaves: &[u8],
        seats: [String; 2],
        seed: u64,
        transcript: Option<&Transcript>,
    ) -> Result<Local, JsValue> {
        let rules = Arc::new(Rules::decode(ruleset).map_err(refusal)?);
        // the ruleset's lexicon in its form: the word graph lexicons ship as, or a sorted list
        let lexicon = Lexicon::of(lexicon, &rules).map_err(refusal)?;
        let engine = Engine::new(rules.clone(), kwg, bot_kwg, leaves, false).map_err(js("tables"))?;
        let bot = |s: &str| -> Result<Option<Bot>, JsValue> { if s.is_empty() { Ok(None) } else { Ok(Some(parse_bot(s)?)) } };
        let bots = [bot(&seats[0])?, bot(&seats[1])?];
        let game = match transcript {
            None => LocalGame::new(rules, seed),
            Some(t) => LocalGame::restore(rules, seed, t, Some(&lexicon)),
        }
        .map_err(refusal)?;
        Ok(Local { engine, lexicon, game, seats, bots })
    }

    /// What `restore` continues from: version, ruleset hash, seed, the seats and the transcript.
    pub fn record(&self) -> Vec<u8> {
        let mut w = rules::codec::Writer::default();
        w.u8(RECORD_VERSION).raw(&self.game.game().rules().hash()).raw(&self.game.seed().to_le_bytes());
        w.bytes(self.seats[0].as_bytes()).bytes(self.seats[1].as_bytes());
        w.raw(&self.game.transcript().encode());
        w.0
    }

    pub fn board(&self) -> Vec<u8> {
        self.game.game().board().to_vec()
    }
    pub fn rack(&self, seat: u8) -> Vec<u8> {
        self.game.rack(seat)
    }
    pub fn to_move(&self) -> u8 {
        self.game.game().to_move()
    }
    pub fn bag(&self) -> u16 {
        self.game.game().bag()
    }
    pub fn scores(&self) -> Vec<i32> {
        self.game.game().scores().to_vec()
    }
    pub fn over(&self) -> bool {
        self.game.game().ended().is_some()
    }
    /// Once the bag is empty, the turns left (the UI's "last turn" marker); undefined before.
    pub fn final_turns(&self) -> Option<u8> {
        self.game.game().final_turns()
    }

    /// The seat to move plays `encoded` (a `rules::Move`; `exchanged` names an exchange's tiles), words checked; returns
    /// its score, or throws the refusal's number. `choice`: even luck's bit for its draw, from the game's accounting
    /// module (STEER on `steer_input`) — a bot's move too (`bot_move`). Without `choice` (until the app steers through
    /// the module), only a human's move, steered here.
    pub fn play(&mut self, encoded: &[u8], exchanged: &[u8], choice: Option<u8>) -> Result<u32, JsValue> {
        let mv = Move::decode(encoded).map_err(refusal)?;
        if let Some(c) = choice {
            return Ok(self.game.play_choosing(&mv, exchanged, c == 1, Some(&self.lexicon)).map_err(refusal)?.score);
        }
        if self.bots[self.game.game().to_move() as usize].is_some() {
            return Err(refusal(rules::Error::NotYourTurn));
        }
        // even luck: the page steers the human's draws too (DESIGN §6b)
        Ok(self.game.play_even(&mut self.engine, &mv, exchanged, Some(&self.lexicon)).map_err(refusal)?.score)
    }

    /// The accounting module's STEER input for `encoded` (as `play` takes it) from the seat to move — lp(move) ‖
    /// lp(exchanged) ‖ lp(block 0) ‖ lp(block 1) ‖ lp(transcript) ‖ luck key — both blocks empty when its draw has no
    /// choice (STEER answers 0, settling the balance ahead: a pass's warms the next).
    pub fn steer_input(&self, encoded: &[u8], exchanged: &[u8]) -> Result<Vec<u8>, JsValue> {
        let mv = Move::decode(encoded).map_err(refusal)?;
        let [b0, b1] = self.game.blocks(&mv, exchanged).map_or([Vec::new(), Vec::new()], |(b, _)| b);
        let mut w = rules::codec::Writer::default();
        w.bytes(encoded).bytes(exchanged).bytes(&b0).bytes(&b1).bytes(&self.game.transcript().encode()).raw(&self.game.luck_key());
        Ok(w.0)
    }

    /// Once the bag is empty (as `luck`), the accounting module's LUCK input: lp(transcript) ‖ luck key (the seed
    /// little-endian, then zeros).
    pub fn luck_input(&self) -> Result<Vec<u8>, JsValue> {
        if self.game.game().ended().is_none() && self.game.game().bag() > 0 {
            return Err(JsError::new("luck: tiles are still in the bag").into());
        }
        Ok(self.module_key_input())
    }

    fn module_key_input(&self) -> Vec<u8> {
        let mut w = rules::codec::Writer::default();
        w.bytes(&self.game.transcript().encode()).raw(&self.game.luck_key());
        w.0
    }

    /// Once the game is over (the blocks not taken are tiles still in the bag before), the accounting module's CHECK
    /// input: LUCK's ‖ count ‖ (choice u8 ‖ lp(the block not taken: empty without a choice))… per turn, as the referee's
    /// Deal gives a friend game's (`LocalGame::choices`).
    pub fn check_input(&self) -> Result<Vec<u8>, JsValue> {
        if self.game.game().ended().is_none() {
            return Err(JsError::new("check_input: the game isn't over").into());
        }
        let mut w = rules::codec::Writer::default();
        w.raw(&self.module_key_input());
        let c = self.game.choices().map_err(refusal)?;
        w.varint(c.len() as u64);
        for (bit, other) in &c {
            w.u8(*bit as u8).bytes(other);
        }
        Ok(w.0)
    }

    /// The bot whose turn it is plays — or, after the scoreless run, claims the end when ahead (only the leader gains
    /// by claiming, DESIGN §2): then it returns undefined. Its draw steered here (until the app steers through the
    /// module: `bot_move`, then `play` with the choice).
    pub fn bot(&mut self, seed: u64) -> Result<Option<Chosen>, JsValue> {
        let Some(c) = self.bot_choice(seed)? else { return Ok(None) };
        // checked against the game's lexicon as restore will check it: a bots' list that isn't a subset of the game's
        // list fails here, not when the game is reopened
        self.game.play_even(&mut self.engine, &c.chosen.mv, &c.chosen.exchanged, Some(&self.lexicon)).map_err(js("bot move refused"))?;
        Ok(Some(c.into()))
    }

    /// The bot whose turn it is picks its move, for `play` with the module's choice — or, after the scoreless run,
    /// claims the end when ahead (only the leader gains by claiming, DESIGN §2): then it returns undefined.
    pub fn bot_move(&mut self, seed: u64) -> Result<Option<Chosen>, JsValue> {
        Ok(self.bot_choice(seed)?.map(Into::into))
    }

    fn bot_choice(&mut self, seed: u64) -> Result<Option<Choice>, JsValue> {
        let seat = self.game.game().to_move();
        let bot = self.bots[seat as usize].ok_or_else(|| JsError::new("a human's turn"))?;
        let g = self.game.game();
        // seat 0's lead in half points, komi counted
        let lead = 2 * (g.scores()[0] - g.scores()[1]) as i64 - g.rules().ruleset().komi_halves as i64;
        let ahead = if seat == 0 { lead > 0 } else { lead < 0 };
        if self.game.game().may_claim_end() && ahead {
            self.game.claim_end().map_err(refusal)?;
            return Ok(None);
        }
        let rack = self.game.rack(seat);
        Ok(Some(self.engine.choose(self.game.game().board(), &rack, bot, &mut Rng(seed))))
    }

    /// Whether the human to move may claim the end now (the previous turns were the scoreless run, DESIGN §2).
    pub fn may_claim_end(&self) -> bool {
        self.game.game().may_claim_end()
    }

    /// The human to move claims the end, scores standing; throws 4 unless `may_claim_end` (or a bot is to move).
    pub fn claim_end(&mut self) -> Result<(), JsValue> {
        if self.bots[self.game.game().to_move() as usize].is_some() {
            return Err(refusal(rules::Error::NotYourTurn));
        }
        self.game.claim_end().map_err(refusal)
    }

    /// How the game ended: 0 not yet, 1 the rules' last turns were played (or the mover had no tiles), 2 claimed, 3
    /// agreed, 4 the turn cap, 5 a resignation (then `outcome` says who).
    pub fn ended(&self) -> u8 {
        match self.game.game().ended() {
            None => 0,
            Some(rules::Ended::TurnsPlayed) => 1,
            Some(rules::Ended::Claimed(_)) => 2,
            Some(rules::Ended::Agreed) => 3,
            Some(rules::Ended::TurnCap) => 4,
            Some(rules::Ended::Forfeit(_)) => 5,
        }
    }

    /// `seat` resigns (a human seat; the app decides whether a bot may). Throws 4 if the game is over or the seat isn't
    /// 0 or 1.
    pub fn resign(&mut self, seat: u8) -> Result<(), JsValue> {
        self.game.resign(seat).map_err(refusal)
    }

    /// Takes back the last `n` turns (coaching takebacks; a resignation counts as the last turn).
    pub fn undo(&mut self, n: usize) -> Result<(), JsError> {
        self.game.undo(n).map_err(js("undo"))
    }

    /// `squares`: (row, col, board code) triples the seat to move is placing.
    pub fn preview(&self, squares: &[u8]) -> Result<Preview, JsValue> {
        preview(self.game.game().rules(), &self.lexicon, self.game.game().board(), squares)
    }

    /// Once over: final scores (before komi) and the winner (-1 for a draw).
    pub fn outcome(&self) -> Option<Vec<i32>> {
        let o = self.game.game().outcome()?;
        Some(vec![o.scores[0], o.scores[1], o.winner.map_or(-1, |w| w as i32)])
    }

    /// What review and luck accounting read (`rules::Transcript`).
    pub fn transcript(&self) -> Vec<u8> {
        self.game.transcript().encode()
    }


    /// Once the bag is empty (DESIGN §6b: before that, live luck would tell how good the other rack is; after, tile
    /// tracking tells it anyway, and the last moves need to know what decides the game; throws before): each draw's luck
    /// (sampled from a seed derived from the game's), and each bot seat's sampling luck (`sampling`). (Draw luck goes to
    /// the accounting module's LUCK once the app reads it there.)
    pub fn luck(&mut self) -> Result<Luck, JsValue> {
        let sampling = self.sampling()?;
        let t = self.game.transcript().clone();
        Ok(Luck { sampling, ..luck(&mut self.engine, &t, self.game.luck_seed())? })
    }

    /// Once the bag is empty (as `luck`), each seat's bot sampling luck (millipoints; 0 for a human seat), recomputed from
    /// the transcript with the data loaded now: the bot's half of a bot game's luck the accounting module doesn't give. A
    /// bot turn those data no longer generate (the bots' words changed since) counts 0.
    pub fn sampling(&mut self) -> Result<Vec<f64>, JsValue> {
        if self.game.game().ended().is_none() && self.game.game().bag() > 0 {
            return Err(JsError::new("luck: tiles are still in the bag").into());
        }
        let mut out = vec![0.0, 0.0];
        let (engine, bots) = (&mut self.engine, self.bots);
        let t = self.game.transcript().clone();
        t.replay(self.game.game().rules().clone(), None, |before, turn, _| {
            let seat = before.to_move();
            if let Some(bot) = bots[seat as usize] {
                let l = engine.sampling_luck(before.board(), before.rack(seat), bot, &turn.mv, &turn.returned);
                out[seat as usize] += l.unwrap_or(0) as f64;
            }
        })
        .map_err(refusal)?;
        Ok(out)
    }
}

/// The daily puzzle of one day (DESIGN §10; the pack format: `engine::puzzle`).
#[wasm_bindgen]
pub struct Puzzle {
    rules: Rules,
    lexicon: Lexicon<'static>,
    turns: [crate::puzzle::Turn; crate::puzzle::TURNS],
    boards: Vec<Vec<u8>>,
}

#[wasm_bindgen]
impl Puzzle {
    /// `day`'s puzzle (days since 1970-01-01 of the player's local date) from `pack` (a puzzles.bin as fetched by its
    /// hash), with `lexicon` the lexicon its ruleset pins, in its form (the word graph), checked against the pin. Throws
    /// a rules number: 1 for an unknown pack version or a day outside the pack, 3 for another lexicon.
    #[wasm_bindgen(constructor)]
    pub fn new(pack: &[u8], lexicon: Vec<u8>, day: u32) -> Result<Puzzle, JsValue> {
        let pack = crate::puzzle::Pack::decode(pack).map_err(refusal)?;
        let turns = pack.day(day).ok_or_else(|| refusal(rules::Error::Malformed))?.clone();
        let rules = Rules::decode(&pack.ruleset).map_err(refusal)?;
        let lexicon = Lexicon::of(lexicon, &rules).map_err(refusal)?;
        let boards = crate::puzzle::boards(&rules, &turns).map_err(refusal)?;
        Ok(Puzzle { rules, lexicon, turns, boards })
    }

    pub fn turns(&self) -> u8 {
        crate::puzzle::TURNS as u8
    }

    /// The ruleset's encoding (its board and tiles).
    pub fn ruleset(&self) -> Vec<u8> {
        self.rules.ruleset().encode()
    }

    /// The board turn `turn` (0-based) is played on; `turns()` gives the board after the last.
    pub fn board(&self, turn: u8) -> Vec<u8> {
        self.boards.get(turn as usize).cloned().unwrap_or_default()
    }

    pub fn rack(&self, turn: u8) -> Vec<u8> {
        self.turns.get(turn as usize).map(|t| t.rack.clone()).unwrap_or_default()
    }

    /// The master move (it advances the board), encoded.
    pub fn master(&self, turn: u8) -> Vec<u8> {
        self.turns.get(turn as usize).map(|t| t.master.encode()).unwrap_or_default()
    }

    /// The turn's top: a placement in the bots' words scoring the full list's best, encoded (`score` gives its score:
    /// what the player's is a percentage of).
    pub fn top(&self, turn: u8) -> Vec<u8> {
        self.turns.get(turn as usize).map(|t| t.top.encode()).unwrap_or_default()
    }

    /// The live preview of tiles placed on turn `turn`'s board (see `Local.preview`).
    pub fn preview(&self, turn: u8, squares: &[u8]) -> Result<Preview, JsValue> {
        let board = self.boards.get(turn as usize).filter(|_| (turn as usize) < crate::puzzle::TURNS);
        preview(&self.rules, &self.lexicon, board.ok_or_else(|| refusal(rules::Error::Malformed))?, squares)
    }

    /// The score of `encoded` (a `rules::Move`) on turn `turn`: a placement of that turn's rack whose words the lexicon
    /// accepts. Throws a rules number otherwise (8 for a word it refuses).
    pub fn score(&self, turn: u8, encoded: &[u8]) -> Result<u32, JsValue> {
        let t = self.turns.get(turn as usize).ok_or_else(|| refusal(rules::Error::Malformed))?;
        let mv = Move::decode(encoded).map_err(refusal)?;
        let board = &self.boards[turn as usize];
        let (_, a, _) = crate::puzzle::place(&self.rules, board, &t.rack, &mv).map_err(refusal)?;
        if a.invalid_words(&self.lexicon).next().is_some() {
            return Err(refusal(rules::Error::InvalidWord));
        }
        Ok(a.score)
    }
}

/// The movegen word graph for a canonical word list (`graph_words` of the pinned graph, the bots' vocabulary, a rung's
/// list), built once per list in a worker and cached on this device (DESIGN §3). Bots and luck trust a graph only as
/// this build; word checks don't use it.
#[wasm_bindgen]
pub fn build_kwg(tiles: &str, word_list: &[u8]) -> Result<Vec<u8>, JsError> {
    let tiles = TileSet::parse(tiles).map_err(js("tiles"))?;
    rules::build_kwg(&tiles, word_list).map_err(js("word list"))
}

/// The canonical word list (a `LexiconForm::List` text: tile labels, a word a line, ascending, so its SHA-256 is the
/// list's) of a shipped word graph whose SHA-256 is `graph_sha256`, its structure checked: what a client fetching only
/// the graph builds the rest from (`build_kwg`'s movegen graph, the bots' vocabulary, the word lookup). Throws a rules
/// number.
#[wasm_bindgen]
pub fn graph_words(tiles: &str, graph: &[u8], graph_sha256: &[u8]) -> Result<Vec<u8>, JsValue> {
    let tiles = TileSet::parse(tiles).map_err(refusal)?;
    let pin: [u8; 32] = graph_sha256.try_into().map_err(|_| refusal(rules::Error::Malformed))?;
    crate::graph_list(&tiles, graph, &pin).map_err(refusal)
}

/// The handicap to suggest for B in a head-to-head series' next game, half points (negative: for A): per finished game
/// (in any order) A's margin and the handicap B had (half points, `Outcome` as the referee reports it) and A's luck
/// less B's (millipoints, `Luck` summed per seat); see `engine::oracle::suggested_handicap`.
#[wasm_bindgen]
pub fn suggested_handicap(margins_halves: &[i32], handicaps_halves: &[i32], luck_milli: &[f64], cap_halves: i32) -> Result<i32, JsError> {
    if margins_halves.len() != handicaps_halves.len() || margins_halves.len() != luck_milli.len() {
        return Err(JsError::new("series: three arrays of one length"));
    }
    let games: Vec<crate::oracle::SeriesGame> = (0..margins_halves.len())
        .map(|i| crate::oracle::SeriesGame {
            margin_halves: margins_halves[i] as i64,
            handicap_halves: handicaps_halves[i] as i64,
            luck_milli: luck_milli[i] as i64,
        })
        .collect();
    Ok(crate::oracle::suggested_handicap(&games, cap_halves as i64) as i32)
}

/// Friend games whose settled steering values `Bots` keeps.
const STEER_GAMES: usize = 8;
