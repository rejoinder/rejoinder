//! A game between two people (DESIGN §5–§7b): the chain of signed events, its deal, forks, adjudication, clocks and the
//! player's own view.
//!
//! Chain: Offer (A = inviter; its id is the root) ← Accept (seq 1, B = taker) ← Turns by the seat the rules say moves
//! (the starter first, so B signs seq 1 and 2 when it starts and nobody waits on the other device). Resign, Abort and
//! Claim sit at a stored position (seq, prev: the head they were signed at) but aren't chain links; notes aren't
//! stored, acks only as their stated receipt times.
//!
//! What is stored depends only on the events seen (but for the bounds: a held event evicted by its cap is fetched again
//! — HELD — and a flooder's own events past the caps can land differently on devices that saw them in different orders;
//! Rebuild, holding them all, gives the answer to converge on) and the result only on what is stored, so devices
//! holding the same events agree whatever order they came in: a chain event is kept iff it is valid on its own branch
//! (metas never remove one); the canonical chain is, from the root, at each node the child with the longest branch,
//! then the earliest signed (a fork's in-time twin beats its late one when both state the same receipt), then the
//! lowest id; with one author forking, the branch the opponent extends is the longer, so it wins, and until then every
//! device shows the same one. An event whose parent (a meta's position) hasn't arrived is held until it does. Bounds
//! against a flooding opponent keep the most useful events of each kind (see the MAX_ constants).
//!
//! Adjudication (DESIGN §6): Apply refuses a validly signed event that breaks the protocol (Illegal) or the rules
//! (RulesReject). Both sides run the game on one pinned module with one pinned word list, so after a re-sync (Rebuild)
//! they can't disagree but through a nondeterminism bug: the host shows the event "refused — Report a problem". An own
//! play from another device that Check refuses is dropped, and its player moves again at that seq.
//!
//! Ends (live()), a function of signed events only. Resignations are final, and abort ends (agreements, declines,
//! voids) stand unless their seats play on past them and are answered (a stale device on each side can resume a game
//! whose Deal was already open; DESIGN §6): the branch shown is cut at the earliest final decision's position — an
//! abort ending the game there (both seats' at one position, "end now" with scores standing among them, or either's
//! alone before the inviter's first Turn: a decline or withdrawal, a loss for that seat, or the inviter's surplus or
//! switched, no result; a seat's abort is withdrawn once it played on past it and was answered), or the earliest
//! resignation (reason 1 concedes a claim: the conceder's timeout), which beats an abort at its own position — wherever
//! it sits in the tree: nothing past the cut counts, not a later sibling, a rules end, an END or a move another device
//! of the resigner made. Else the canonical branch: the rules' end of it (the last play, an END, the turn cap), else a
//! standing claim (DESIGN §7): past the mover's deadline the waiting player signs a CLAIM; any Turn at that position
//! signed in time, or late but before the claim, beats it, and it lapses once the claimant plays on; otherwise it
//! stands, provisional until the mover concedes — and the deal stays hidden until then (DESIGN §7: an in-time move can
//! still resume the game). `now` decides only what is shown (the clock, CLAIMABLE).
//!
//! Clocks (DESIGN §7; v1 is correspondence only): a Turn is charged from max(t_prev, its received_at) — the mover's
//! stated receipt, uncapped, so a move published days late (a phone signing offline) arrives in time from its receipt —
//! or t_prev + G when it states none (after a restore), t_prev = the answered event's anchor (its signing time, never
//! before the event it answered), G = min(24 h, the per-move limit). The waiting side's clock: deadline(). A move
//! after its deadline continues the game while unclaimed, its bank spent. Signing times and receipts are self-reported:
//! a modified client that backdates or withholds a move costs its recipient the time that passes before it arrives
//! (DESIGN §6's accepted cheats).
//!
//! State: the compact transcript of DESIGN §6/§7b — the Offer and its ruleset, every accepted event as (created_at,
//! sig, body), receipt times, ack receipts and held events. It holds no key or deck secret (re-derived from the
//! identity on every call) but does hold the opponent's exchange returns: private, kept out of problem reports while
//! the game runs. Only the player's own view leaves the referee until the game ends.
use crate::clock::{Clock, TimeControl};
use crate::codec::{Reader, Writer};
use crate::deal::{self, Deal};
use crate::event::{self, Body, Incoming, Parsed, Spec, ty};
use crate::hash::{h, kdf, mac};
use crate::{Error, Result, b64, keys, nip44, nostr, secp};
use alloc::sync::Arc;
use alloc::vec;
use alloc::vec::Vec;
use rules::{DrawRule, Lexicon, Move, Rules};

pub const A: u8 = 0;
pub const B: u8 = 1;
/// The most bytes one turn adds to a self-index record (Game::record): the opponent's chain event — seat 1, created_at
/// 5 (unix seconds), signature 64, lp(body) 1 + a TURN's body ≤ 64 (version 1, type 1, seq ≤ 2, prev 32, received_at ≤
/// 6 (ms), lp(move) ≤ 1 + 4 + MAX_BOARD for a place spanning the board, lp(returned) 1 (an exchange's move and returns
/// take less), choice 1), received ≤ 6, unchecked 1 — and the ack of it (index ≤ 2, seat 1, received ≤ 6); an own turn,
/// which the record keeps without signature or receipt, 70 less.
pub const RECORD_TURN_BOUND: usize = 1 + 5 + 64 + 1 + (1 + 1 + 2 + 32 + 6 + (1 + 4 + MAX_BOARD) + 1 + 1) + 6 + 1 + 9;
pub const RECORD_OWN_TURN_BOUND: usize = RECORD_TURN_BOUND - 64 - 6;
/// The raw record a self-index event can carry (DESIGN §7b): strfry's default 65,536-byte events (2026-10-25: every
/// relay of the build's list took a 60,399-B addressable event; recheck when the relays tool's record-size test fails a
/// listed relay), after NIP-44's padding (above 32 KB it steps by 8 KB) and base64, leave about 30.7 KB.
pub const RECORD_BUDGET: usize = 30_700;
/// A record's header at most: version and me 2, lp(Offer) ≤ 2 + MAX_BODY, lp(ruleset) ≤ 2 + MAX_RULESET, the taker
/// key 33, counts (chain and acks ≤ 2 each, metas and held 1) and the lost mark 7, the Accept with full terms and its
/// ack (seat 1, created_at 5, signature 64, lp(body) 2 + version, type and seq 3, prev 32, identity 32, attestation 64,
/// lp(terms) 2 + MAX_TERMS, received 6, unchecked 1; the ack 9), and every meta a seat may keep (a resignation and
/// MAX_METAS Aborts and Claims each) with their acks: the opponent's at 123 B, the own ones (no signature or receipt)
/// with the opponent's ack at 53.
pub const RECORD_HEADER_BOUND: usize = 2 + 2 + event::MAX_BODY + 2 + MAX_RULESET + 33 + 7 + (1 + 5 + 64 + 2 + 3 + 32 + 32 + 64 + 2 + event::MAX_TERMS + 6 + 1 + 9) + (2 * MAX_METAS + 1) * (123 + 53);
/// The most turns one record holds on one honest branch, turns alternating between the seats (a flooding opponent's
/// forks can outgrow it: Record then refuses). rules::TURN_CAP may not exceed it (DESIGN §2's cap, derived
/// from this encoder).
pub const RECORD_TURNS: usize = 2 * (RECORD_BUDGET - RECORD_HEADER_BOUND) / (RECORD_TURN_BOUND + RECORD_OWN_TURN_BOUND);
const _: () = assert!(rules::TURN_CAP as usize <= RECORD_TURNS);

// The bounds below are part of a protocol version's semantics (they decide which events count): change them only with a
// new version. Honest games reach MAX_METAS (claims beaten by in-time moves, old offers pile up) but only a flood
// makes an eviction matter. A seat's chain events need no cap of their own: each needs a stored parent by the other
// seat, MAX_SIBLINGS bounds them per seq, and the rules bound a game's length.
/// Events one author may have at one seq (admit()): the ones the other seat extended (a link, meta or held event of
/// its), then the ones a decision names (a resignation, an early-window abort), then the lowest ids.
const MAX_SIBLINGS: usize = 3;
/// Per seat: held events (lowest seq first), acks of events not stored (lowest id first), Aborts (one of each kind per
/// position: "end now" and the rest; those that decide something first — trim()) and Claims (one per position),
/// latest positions first. Honest traffic needs a few of each.
const MAX_HELD: usize = 4;
const MAX_STRAY_ACKS: usize = 8;
const MAX_METAS: usize = 4;
/// The delivery delay a move stating no receipt (unknown, after a restore) is excused (with the per-move limit when
/// shorter): G.
const GRACE_MS: u64 = 86_400_000;
/// A Turn may be signed at most this long before the event it answers, so DESIGN §5's catch-up (`since: anchor − 1 h`)
/// finds every successor.
const SLACK_S: u64 = 3600;
/// The longest an Offer may stay open (s; DESIGN §5: 7 days).
const MAX_OFFER_S: u64 = 7 * 86_400;
/// An event dated further than this past the receiving device's clock waits (Apply status Clock) rather than being
/// stored: relays refuse such events too, and a move from the future would make its answer look late.
const FUTURE_MS: u64 = 10 * 60_000;
/// Further than this ahead it's no honest skewed clock but a modified client's: Malformed (ignored), not waited for.
const MAX_AHEAD_MS: u64 = 86_400_000;
/// A finished game (by any end but a resignation, which nothing overturns) waits — HELD — for an event past its head
/// only this long after this device first held it: another device's twin still draining, not a forger's pin.
const ENDED_WAIT_MS: u64 = 3 * 86_400_000;

/// An event signed at `t` (ms) against the host's clock (k.clock, whatever the receipt): Clock while it's dated past
/// FUTURE_MS ahead (it waits) or there's no clock, Malformed past MAX_AHEAD_MS; not checked again for what this
/// player's state already holds or held (Rebuild's blobs, settled held events).
fn ahead(k: &Keys, t: u64) -> Result<()> {
    if k.stored || (k.clock != 0 && t <= k.clock.saturating_add(FUTURE_MS)) {
        Ok(())
    } else if k.clock != 0 && t > k.clock.saturating_add(MAX_AHEAD_MS) {
        Err(Error::Malformed)
    } else {
        Err(Error::Clock)
    }
}
/// The events a rebuild refused for good, with their statuses.
pub type Refused = Vec<([u8; 32], Error)>;

/// Heapsort (unstable: every caller sorts by a total key, or ties don't matter): O(n log n) for Rebuild's batch-sized
/// lists, and one small loop per element type keeps several copies of core's sort out of the wasm module.
fn sort_by<T>(v: &mut [T], less: impl Fn(&T, &T) -> bool) {
    let sift = |v: &mut [T], mut root: usize, end: usize| loop {
        let mut child = 2 * root + 1;
        if child >= end {
            break;
        }
        if child + 1 < end && less(&v[child], &v[child + 1]) {
            child += 1;
        }
        if !less(&v[root], &v[child]) {
            break;
        }
        v.swap(root, child);
        root = child;
    };
    for i in (0..v.len() / 2).rev() {
        sift(v, i, v.len());
    }
    for end in (1..v.len()).rev() {
        v.swap(0, end);
        sift(v, 0, end);
    }
}

/// `t` + `ms`, clamped to the u64 range.
fn after(t: u64, ms: i64) -> u64 {
    t.saturating_add_signed(ms)
}

/// Chain links (what a held event can wait for).
fn is_link(t: u8) -> bool {
    matches!(t, ty::ACCEPT | ty::TURN | ty::END)
}

fn need(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::Illegal) }
}

/// A lexicon's bytes — its word graph, or a canonical word list (rules::LexiconForm) — with their SHA-256, computed
/// once when they were loaded; a game uses them when its ruleset pins that hash.
pub struct Words<'a> {
    pub text: &'a [u8],
    pub hash: [u8; 32],
}

impl<'a> Words<'a> {
    pub fn new(text: &'a [u8]) -> Words<'a> {
        Words { text, hash: rules::word_list_hash(text) }
    }

    /// The game's lexicon when these are its bytes (the hash was checked once; lookups are total on any bytes).
    pub fn lexicon(&self, rules: &Rules) -> Option<Lexicon<'a>> {
        let id = &rules.ruleset().lexicon;
        if self.hash != id.hash {
            return None;
        }
        match id.form {
            rules::LexiconForm::Dawg => Lexicon::graph_unpinned(self.text, rules.tiles()).ok(),
            rules::LexiconForm::List => Some(Lexicon::unpinned(self.text, rules.tiles())),
        }
    }
}

/// A ruleset this module can referee: at most MAX_RULESET bytes (and, as the rules parse it, a board at most MAX_BOARD
/// squares a side: a self-index record's bounds count on both).
pub fn ruleset(bytes: &[u8]) -> Result<Rules> {
    if bytes.len() > MAX_RULESET {
        return Err(Error::Malformed);
    }
    Rules::decode(bytes).map_err(|_| Error::Malformed)
}

/// The largest ruleset encoding a game may name (today's standard one is 715 B).
pub const MAX_RULESET: usize = 1024;
/// v1's largest board side: the beta plays one 15×15 board (a bigger board is a new version with its own record bound).
pub const MAX_BOARD: usize = 15;
// v1's board bound is the rules' (no check of its own), and so is event decode's longest Place: changing theirs
// needs a new version with its own record bound.
const _: () = assert!(rules::MAX_DIM == MAX_BOARD);
/// The most events one deletion request (ops.rs Delete) names: relays cap an event's size.
pub const DELETE_IDS: usize = 100;

/// An Offer with its attestation checked, and its ruleset when the host has it.
pub struct OfferInfo {
    pub o: event::Offer,
    pub id: [u8; 32],
    pub rules: Option<Rules>,
}

/// Reads an Offer (a stranger's bytes) and checks its attestation. UnknownVersion: another protocol version's (its
/// module reads it); Malformed for a ruleset that isn't the one the Offer names.
pub fn read_offer(bytes: &[u8], ruleset_bytes: Option<&[u8]>) -> Result<OfferInfo> {
    let info = parse_offer(bytes, ruleset_bytes)?;
    let o = &info.o;
    need(secp::valid_xonly(&o.inviter) && o.expires > o.created && o.expires <= o.created.saturating_add(MAX_OFFER_S))?;
    event::check_attestation(&info.o.identity, &info.o.attestation, 0, &info.id, &info.o.inviter)?;
    Ok(info)
}

/// An Offer as stored in this device's own state (checked when it was stored).
fn parse_offer(bytes: &[u8], ruleset_bytes: Option<&[u8]>) -> Result<OfferInfo> {
    let p = Parsed::decode(bytes)?;
    let Body::Offer(o) = p.body else { return Err(Error::Malformed) };
    let id = o.id(p.version);
    let rules = match ruleset_bytes {
        Some(b) => {
            let r = ruleset(b)?;
            if r.hash() != o.ruleset {
                return Err(Error::Malformed);
            }
            Some(r)
        }
        None => None,
    };
    Ok(OfferInfo { o, id, rules })
}

/// A stored chain event or meta in compact form, with its id and parsed body cached.
#[derive(Clone, Debug)]
struct Ev {
    id: [u8; 32],
    seat: u8,
    created_at: u64,
    sig: [u8; 64],
    body: Vec<u8>,
    p: Parsed,
    /// The first receipt on any of this player's devices (ms; 0 unknown); an own event's first relay OK (Published), or
    /// the earliest a device of this player fetched it from a relay (a late stand-in); 0 until known.
    received: u64,
    /// A play applied without the word list (the push handler): Check decides it.
    unchecked: bool,
}

impl Ev {
    fn seq(&self) -> u32 {
        self.p.seq
    }
    fn prev(&self) -> &[u8; 32] {
        &self.p.prev
    }
    fn t(&self) -> u64 {
        self.created_at.saturating_mul(1000)
    }
}

/// An event waiting for its parent, as handed over, with what decrypting it showed.
#[derive(Clone, Debug)]
struct Held {
    raw: Vec<u8>,
    /// Its receipt as given (0: unknown — a restore), kept as stated when it settles.
    received: u64,
    /// When this device first held it (the clock), for ENDED_WAIT_MS.
    since: u64,
    id: [u8; 32],
    seat: u8,
    seq: u32,
    prev: [u8; 32],
}

/// The earliest receipt a seat's acks stated for an event.
#[derive(Clone, Copy, Debug)]
struct Ack {
    id: [u8; 32],
    seat: u8,
    received: u64,
}

#[derive(Clone)]
pub struct Game {
    /// This device's seat.
    pub me: u8,
    offer: Vec<u8>,
    o: event::Offer,
    offer_id: [u8; 32],
    /// Per-game public keys by seat; B's is zero until an Accept is stored.
    keys: [[u8; 32]; 2],
    taker: bool,
    ruleset: Vec<u8>,
    rules: Arc<Rules>,
    /// Accepts and Turns: the branch tree.
    chain: Vec<Ev>,
    /// Resign, Abort and Claim events.
    metas: Vec<Ev>,
    held: Vec<Held>,
    acks: Vec<Ack>,
    /// Since the last Rebuild with events the held cap pushed an event out, the sibling cap turned one away or evicted
    /// one (a flood), the meta cap evicted an Abort that isn't withdrawn, or Rebuild deferred one dated ahead of the
    /// clock (`now`): only a Rebuild with the game's events brings it back and agrees (HELD).
    lost: bool,
    /// Events the caps pushed out on this device (twins the sibling cap turned away or evicted, held events the held
    /// cap evicted; per seat the MAX_HELD lowest (seq, id)), until Apply or Rebuild is given them again: HELD waits for
    /// them whatever their seq (a resignation ends the wait; ENDED_WAIT_MS on a game finished otherwise). Not in a
    /// Record, which marks the state lost instead.
    out: Vec<Out>,
}

#[derive(Clone, Copy, Debug)]
struct Out {
    id: [u8; 32],
    seat: u8,
    seq: u32,
    since: u64,
}

/// Why a game ended. Seats: 0 = A, 1 = B.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    Rules,
    Resign(u8),
    /// The seat ran out of time: claimed by the other (provisional until conceded), or conceded.
    Timeout(u8),
    /// Agreed (None), or one seat declined or withdrew before the inviter's first Turn — a loss for it (DESIGN §7c).
    Abort(Option<u8>),
    /// The inviter turned the Accept away before its first Turn, the abort's reason: 1 surplus (beyond its max takers),
    /// 2 switched (it kept another Accept of the taker's). No result, and no head-to-head counts it (DESIGN §6).
    Void(u8),
    /// Ends with scores standing (DESIGN §2), decided like a rules end: the seat that claimed the end after the
    /// scoreless turns (an END in place of a move), both seats agreeing to end now (aborts with reason 3 at one
    /// position), the rules' turn cap.
    Claimed(u8),
    AgreedEnd,
    Cap,
}

impl End {
    pub fn code(&self) -> (u8, u8) {
        match *self {
            End::Rules => (0, 2),
            End::Resign(s) => (1, s),
            End::Timeout(s) => (2, s),
            End::Abort(s) => (3, s.unwrap_or(2)),
            End::Void(reason) => (3 + reason, A),
            End::Claimed(s) => (6, s),
            End::AgreedEnd => (7, 2),
            End::Cap => (8, 2),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Terminal {
    pub end: End,
    pub winner: Option<u8>,
    /// Final scores by seat (leftovers applied).
    pub scores: [i32; 2],
    /// A's margin in half-points with komi and the handicap at an end with scores standing (0, 6–8: its sign is the
    /// winner's); 0 otherwise.
    pub margin: i64,
    /// A claimed timeout not yet conceded: a Turn the mover signed in time can still arrive and resume the game.
    pub provisional: bool,
}

/// What an Apply did, for the host.
#[derive(Default, Debug)]
pub struct Report {
    /// False for a duplicate (whose returned state may still differ: store it) or an event that changes nothing.
    pub new: bool,
    pub ty: u8,
    pub seat: u8,
    pub seq: u32,
    pub id: [u8; 32],
    /// A play applied without its words checked: run Check once the word list is loaded.
    pub unchecked: bool,
    /// Held until an event it builds on arrives (fetch the gap); its type, seat and seq are known.
    pub held: bool,
    /// The state returned is a new game (an Accept applied to an Offer state): store it under its game id and keep
    /// the Offer state for other takers.
    pub new_game: bool,
    /// Own events that left the canonical chain (a fork lost): show it, drop them from the outbox.
    pub rolled_back: Vec<[u8; 32]>,
    /// An Accept's terms, a note's or an ack's payload.
    pub app: Vec<u8>,
    /// An ack's acknowledged event and stated receipt time.
    pub ack: Option<([u8; 32], u64)>,
    /// A Turn's main word (tile labels) and score, for a notification.
    pub word: Vec<u8>,
    pub score: u32,
    /// Held events this Apply could now apply too: (id, seat, type, seq).
    pub settled: Vec<([u8; 32], u8, u8, u32)>,
    /// The acks Apply was asked to sign: for this event and the opponent's settled ones.
    pub acks: Vec<Vec<u8>>,
    /// Held events this call refused once their parent arrived (dropped): re-sync and show them refused, as for 8/9.
    pub refused: Vec<([u8; 32], Error)>,
}

/// A played turn as the view and the deal show it.
#[derive(Clone, Debug)]
pub struct TurnRec {
    pub seat: u8,
    pub mv: Move,
    pub drawn: Vec<u8>,
    pub returned: Vec<u8>,
    pub score: u32,
    /// The main word's tile labels (a place), as the board shows them.
    pub word: Vec<u8>,
    pub created_at: u64,
    pub received: u64,
    pub id: [u8; 32],
    /// Even luck: the Turn's choice bit and the block it didn't take (empty when there was no choice).
    pub choice: bool,
    pub other: Vec<u8>,
}

/// The player's own view (DESIGN §6 view invariant): nothing of the opponent's rack, the draws or the bag order.
pub struct View {
    pub version: u64,
    pub me: u8,
    pub offer_id: [u8; 32],
    pub game_id: Option<[u8; 32]>,
    pub keys: [[u8; 32]; 2],
    pub identities: [[u8; 32]; 2],
    /// The next chain seq and the head it extends (the Offer id before an Accept), with its signing time (s).
    pub seq: u32,
    pub head: [u8; 32],
    pub head_time: u64,
    pub starter: Option<u8>,
    pub to_move: Option<u8>,
    pub flags: u32,
    pub bag: u32,
    pub rack_counts: [u32; 2],
    pub rack: Vec<u8>,
    pub scores: [i32; 2],
    pub board: Vec<u8>,
    /// ms.
    pub banks: [i64; 2],
    /// The mover's deadline as this device sees it (ms).
    pub deadline: Option<u64>,
    /// The earliest receipt (ms) the other seat's acks stated for the event the mover answers, when this player
    /// signed it ("Ana hasn't received your move yet" until then).
    pub acked: Option<u64>,
    /// The Offer's signing time (unix s); an inviter device's first query for Accepts uses `since: created − 1 h` (an
    /// Accept may be dated up to an hour before it).
    pub created: u64,
    /// Half-points to the taker at the end (negative: to the inviter).
    pub handicap: i32,
    /// The ruleset's komi (half-points to the second player).
    pub komi: i16,
    pub terminal: Option<Terminal>,
    pub lexicon: [u8; 32],
    pub ruleset: Vec<u8>,
    pub first: u8,
    pub tc: TimeControl,
    pub expires: u64,
    pub terms: [Vec<u8>; 2],
    /// Played turns; the opponent's exchanges without their returned tiles, nobody's draws.
    pub moves: Vec<TurnRec>,
    /// The Accept's id and ordering key (unix s): max(its signing time, the Offer's created) — every inviter device
    /// orders one Offer's Accepts by (key, id) to keep the same ones (DESIGN §6).
    pub accept: Option<([u8; 32], u64)>,
}

/// The whole deal of a finished game.
pub struct DealRecord {
    pub game_id: [u8; 32],
    pub starter: u8,
    pub terminal: Terminal,
    pub transcript: rules::Transcript,
    /// Per turn: created_at (s), received_at (ms).
    pub times: Vec<(u64, u64)>,
    /// The luck sampler's key (engine `luck_seed_of`; DESIGN §6b).
    pub luck: [u8; 32],
    /// Per turn, even luck's choice bit and the block not taken (review re-runs steering on them).
    pub choices: Vec<(bool, Vec<u8>)>,
}

pub mod flag {
    /// An opponent's play awaits its word check (Check with the word list).
    pub const UNCHECKED: u32 = 1;
    // 2: unused.
    /// The mover is past its deadline as this device sees it and this player is waiting: it may claim (DESIGN §7).
    pub const CLAIMABLE: u32 = 4;
    /// An abort this player (ABORT_MINE) or the opponent (ABORT_THEIRS) proposed at the head of a running game.
    pub const ABORT_MINE: u32 = 8;
    pub const ABORT_THEIRS: u32 = 16;
    /// The terminal is a claimed timeout the mover hasn't conceded: a Turn signed in time can still arrive and resume
    /// the game.
    pub const PROVISIONAL: u32 = 32;
    /// An event past the head is held for one it builds on (below the head too when its parent's slot is full: a
    /// flood), a cap pushed one out (the held cap, the sibling cap or the meta cap in a flood) and no Apply or Rebuild
    /// has been given it again, or Rebuild deferred one dated ahead of the clock (`now`): fetch the game's events and
    /// Rebuild with them — once per open, not in a loop. A Rebuild with the game's events clears it (held events whose
    /// parent it saw and neither stored nor holds are dropped) unless an event past the head still waits for one no
    /// relay has: it then stays until that event arrives, the game passes it, a resignation ends the game, or (any
    /// other final end) 3 days pass from when this device first held it (ENDED_WAIT_MS).
    pub const HELD: u32 = 64;
    /// An "end now, scores stand" this player (END_MINE) or the opponent (END_THEIRS) proposed at the head.
    pub const END_MINE: u32 = 128;
    pub const END_THEIRS: u32 = 256;
    /// The player to move may end the game in place of a move, scores standing (Declare 7): the previous turns were
    /// scoreless (DESIGN §2).
    pub const MAY_END: u32 = 512;
    /// The opponent is known to have this player's newest events (each it signed in its latest second and, once the
    /// game is over, those at its end): her ack of it, or an event of hers built on it — Forget me may delete this
    /// player's events once the game is over.
    pub const HAD: u32 = 1024;
}

/// A replayed branch.
#[derive(Clone)]
struct Live {
    /// Chain indices from the Accept on (never empty).
    path: Vec<usize>,
    deal: Deal,
    starter: u8,
    game: rules::Game,
    clock: Clock,
    turns: Vec<TurnRec>,
    /// The rules ended the game.
    ended: bool,
    /// A claim standing at the head (no Turn beat it): its signing time (ms).
    claim: Option<u64>,
}

impl Live {
    /// The branch's state at its head without its history (what a child's step needs).
    fn light(&self, at: usize) -> Live {
        Live { path: vec![at], deal: self.deal.clone(), starter: self.starter, game: self.game.clone(), clock: self.clock, turns: Vec::new(), ended: self.ended, claim: None }
    }

    /// The head: the event the mover answers.
    fn answered(&self) -> usize {
        *self.path.last().unwrap_or(&0)
    }

    fn mover(&self) -> u8 {
        self.game.to_move() ^ self.starter
    }
}

/// How a step treats words: as stored, against the list now (refusing a play the list can't check when `required`),
/// or checking only plays still marked unchecked.
#[derive(Clone, Copy)]
enum WordMode<'a, 'b> {
    Trust,
    Now(Option<&'a Lexicon<'b>>, bool),
    Recheck(&'a Lexicon<'b>),
}

/// Per-game secrets with one opponent key, re-derived from the identity (one ECDH).
#[derive(Clone, Copy)]
struct Secrets {
    sk: [u8; 32],
    conv: [u8; 32],
    deck: [u8; 32],
}

/// This player's per-game key for one call, and the secrets with each opponent key met in it.
struct Keys {
    sk: [u8; 32],
    cache: Vec<([u8; 32], Secrets)>,
    /// Branches replayed up to links this call met (their ids), so their children step from them: the last few.
    live: Vec<([u8; 32], Live)>,
    /// Rebuild: no report of what moved off the branch shown.
    quiet: bool,
    /// Rebuild: the event comes from this player's own state blob (its dates were checked when it was stored); also
    /// set while held events are settled (checked on arrival).
    stored: bool,
    /// The host's corrected clock (ms) for the future-date check, apart from the receipt (0 when unknown).
    clock: u64,
    /// Rebuild: links a decision names (a resignation, an early-window abort), pinned before their twins arrive.
    pins: Vec<[u8; 32]>,
    /// A play past the per-seq cap was turned away for want of the word list: a Rebuild keeps HELD for one with it.
    capped: bool,
}

fn main_word(rules: &Rules, w: &rules::Word) -> Vec<u8> {
    let mut s = Vec::new();
    for &c in &w.tiles {
        s.extend_from_slice(rules.tiles().board_label(c).as_bytes());
    }
    s
}

impl Game {
    fn game_id_for(&self, taker: &[u8; 32]) -> [u8; 32] {
        h("game", &[&self.offer_id, taker])
    }

    /// H("game", [Offer id, taker key]); None before a taker is known.
    pub fn game_id(&self) -> Option<[u8; 32]> {
        self.taker.then(|| self.game_id_for(&self.keys[B as usize]))
    }

    fn other(&self) -> u8 {
        1 - self.me
    }

    fn own_sk(&self, identity: &[u8; 32]) -> Result<[u8; 32]> {
        let sk = if self.me == A { keys::inviter(identity, &self.offer_id)? } else { keys::taker(identity, &self.offer_id)? };
        // Not this game's player: the host passed another identity.
        if secp::public(&sk)? != self.keys[self.me as usize] {
            return Err(Error::BadKey);
        }
        Ok(sk)
    }

    fn keys(&self, identity: &[u8; 32]) -> Result<Keys> {
        Ok(Keys { sk: self.own_sk(identity)?, cache: Vec::new(), live: Vec::new(), quiet: false, stored: false, clock: 0, pins: Vec::new(), capped: false })
    }

    /// The secrets with `opponent` as the other per-game key (B's is the candidate's while an Offer state meets it).
    fn secrets_with(&self, k: &mut Keys, opponent: &[u8; 32]) -> Result<Secrets> {
        if let Some((_, s)) = k.cache.iter().find(|(o, _)| o == opponent) {
            return Ok(*s);
        }
        let x = secp::ecdh_x(&k.sk, opponent)?;
        let b = if self.me == B { &self.keys[B as usize] } else { opponent };
        let s = Secrets { sk: k.sk, conv: nip44::conversation_from_x(&x), deck: deal::secret(&x, event::VERSION, &self.game_id_for(b)) };
        k.cache.push((*opponent, s));
        Ok(s)
    }

    fn secrets(&self, identity: &[u8; 32]) -> Result<Secrets> {
        if !self.taker {
            return Err(Error::Missing);
        }
        let mut k = self.keys(identity)?;
        self.secrets_with(&mut k, &self.keys[self.other() as usize])
    }

    fn spec<'a>(&'a self, e: &'a Ev, conv: &'a [u8; 32]) -> Spec<'a> {
        Spec { kind: event::KIND, created_at: e.created_at, other: &self.keys[1 - e.seat as usize], conv, reference: None, body: &e.body }
    }

    fn find(&self, id: &[u8; 32]) -> Option<usize> {
        self.chain.iter().position(|e| e.id == *id)
    }

    /// The charge basis for `mover`'s answer to `head` stating receipt `received` (DESIGN §7: uncapped): max(t_prev,
    /// received); t_prev + G when it states none (unknown, after a restore); t_prev for a mover answering its own event
    /// (the taker opening). An honest move published days late (a phone signing offline) arrives in time from its
    /// receipt; a modified client could beat any claim by backdating anyway (DESIGN §6's accepted cheats), so no cap.
    fn basis(&self, head: &Ev, mover: u8, received: u64) -> u64 {
        match (head.seat == mover, received) {
            (true, _) => self.anchor(head),
            (false, 0) => self.anchor(head).saturating_add(self.o.tc.limit.min(GRACE_MS)),
            (false, r) => self.anchor(head).max(r),
        }
    }

    /// When the event a mover answers can first have reached it: its signing time, but never before the event it
    /// answered in turn (the mover's own previous one; the Offer for an Accept) — a move can't be backdated before the
    /// event it answered. Signing times are self-reported: a modified client that backdates or withholds a move costs
    /// its recipient the time that passes before it arrives (DESIGN §6's accepted cheats).
    fn anchor(&self, e: &Ev) -> u64 {
        let parent = if e.seq() == 1 { self.o.created.saturating_mul(1000) } else { self.find(e.prev()).map_or(0, |i| self.chain[i].t()) };
        e.t().max(parent)
    }

    /// The earliest receipt the seat that didn't sign `e` stated in an ack.
    fn ack_of(&self, e: &Ev) -> Option<u64> {
        self.acks.iter().filter(|a| a.id == e.id && a.seat != e.seat).map(|a| a.received).min()
    }

    // ---- creating a game ---------------------------------------------------------------------------------------

    /// A's Offer (ops.rs Offer): the state and the Offer bytes for the link.
    #[allow(clippy::too_many_arguments)]
    pub fn offer(identity: &[u8; 32], now: u64, nonce: &[u8; 32], ruleset_bytes: &[u8], first: u8, handicap: i32, tc: TimeControl, expires: u64, terms: &[u8]) -> Result<(Game, Vec<u8>)> {
        if now < 1000 {
            return Err(Error::Clock);
        }
        let rules = ruleset(ruleset_bytes)?;
        if first > 2 || handicap.unsigned_abs() as u64 > event::MAX_HANDICAP {
            return Err(Error::Malformed);
        }
        if terms.len() > event::MAX_TERMS {
            return Err(Error::BadLength);
        }
        // Offers expire (DESIGN §5).
        need(expires > now / 1000 && expires <= (now / 1000).saturating_add(MAX_OFFER_S))?;
        let mut o = event::Offer { nonce: *nonce, ruleset: rules.hash(), first, handicap, tc, created: now / 1000, expires, identity: secp::public(identity)?, terms: terms.to_vec(), inviter: [0; 32], attestation: [0; 64] };
        let offer_id = o.id(event::VERSION);
        o.inviter = secp::public(&keys::inviter(identity, &offer_id)?)?;
        o.attestation = event::attest(identity, 0, &offer_id, &o.inviter)?;
        let offer = Parsed { version: event::VERSION, seq: 0, prev: [0; 32], body: Body::Offer(o.clone()) }.encode();
        if offer.len() > event::MAX_BODY {
            return Err(Error::BadLength);
        }
        Ok((Game::new(A, offer.clone(), o, offer_id, ruleset_bytes.to_vec(), rules), offer))
    }

    fn new(me: u8, offer: Vec<u8>, o: event::Offer, offer_id: [u8; 32], ruleset: Vec<u8>, rules: Rules) -> Game {
        let keys = [o.inviter, [0; 32]];
        Game { me, offer, o, offer_id, keys, taker: false, ruleset, rules: Arc::new(rules), chain: Vec::new(), metas: Vec::new(), held: Vec::new(), acks: Vec::new(), lost: false, out: Vec::new() }
    }

    /// This identity's seat in the game an Offer starts, with nothing signed (ops.rs Join).
    pub fn join(identity: &[u8; 32], offer: &[u8], ruleset_bytes: &[u8]) -> Result<Game> {
        let info = read_offer(offer, Some(ruleset_bytes))?;
        let rules = info.rules.ok_or(Error::Missing)?;
        let me = if secp::public(identity)? == info.o.identity { A } else { B };
        let mut g = Game::new(me, offer.to_vec(), info.o, info.id, ruleset_bytes.to_vec(), rules);
        if me == B {
            g.keys[B as usize] = secp::public(&keys::taker(identity, &g.offer_id)?)?;
            g.taker = true;
        }
        g.own_sk(identity)?;
        Ok(g)
    }

    /// B's Accept (ops.rs Accept): B's key depends only on its identity and the Offer id, so its devices agree.
    pub fn accept(identity: &[u8; 32], now: u64, offer: &[u8], ruleset_bytes: &[u8], terms: &[u8]) -> Result<(Game, event::Signed)> {
        let mut g = Game::join(identity, offer, ruleset_bytes)?;
        need(g.me == B && now / 1000 <= g.o.expires)?;
        // An Accept signed over an hour before the Offer is refused by the inviter: say so here instead.
        if now < 1000 || (now / 1000).saturating_add(SLACK_S) < g.o.created {
            return Err(Error::Clock);
        }
        if terms.len() > event::MAX_TERMS {
            return Err(Error::BadLength);
        }
        let attestation = event::attest(identity, 1, &g.offer_id, &g.keys[B as usize])?;
        let p = Parsed { version: event::VERSION, seq: 1, prev: g.offer_id, body: Body::Accept { identity: secp::public(identity)?, attestation, terms: terms.to_vec() } };
        let sec = g.secrets(identity)?;
        g.start(&sec, 0)?;
        let e = g.own_ev(now / 1000, p);
        let signed = g.sign_own(&sec, e)?;
        Ok((g, signed))
    }

    // ---- the branch tree -----------------------------------------------------------------------------------------

    /// Each entry's parent index (None: the root, i.e. an Accept), by a sorted id index.
    fn parents(&self) -> Vec<Option<usize>> {
        let mut idx: Vec<usize> = (0..self.chain.len()).collect();
        sort_by(&mut idx, |&a, &b| self.chain[a].id < self.chain[b].id);
        let look = |id: &[u8; 32]| idx.binary_search_by(|&i| self.chain[i].id.cmp(id)).ok().map(|k| idx[k]);
        self.chain.iter().map(|e| if e.seq() == 1 { None } else { look(e.prev()) }).collect()
    }

    /// Chain indices from seq 1 to `i`.
    fn path_to(&self, i: usize) -> Result<Vec<usize>> {
        let mut path = vec![i];
        let mut cur = i;
        while self.chain[cur].seq() > 1 {
            cur = self.find(self.chain[cur].prev()).ok_or(Error::Missing)?;
            path.push(cur);
            if path.len() > self.chain.len() {
                return Err(Error::Malformed);
            }
        }
        path.reverse();
        Ok(path)
    }

    /// From the root, at each node the child with the longest branch, then the earliest signed (a fork's in-time twin
    /// beats its late one when both state the same receipt), then the lowest id.
    fn canonical(&self) -> Vec<usize> {
        let n = self.chain.len();
        let parent = self.parents();
        let mut order: Vec<usize> = (0..n).collect();
        sort_by(&mut order, |&a, &b| self.chain[a].seq() > self.chain[b].seq());
        let mut height = vec![1u32; n];
        for &i in &order {
            if let Some(p) = parent[i] {
                height[p] = height[p].max(height[i] + 1);
            }
        }
        let mut path = Vec::new();
        let mut cur: Option<usize> = None;
        while path.len() < n {
            let best = (0..n)
                .filter(|&i| parent[i] == cur && (cur.is_some() || self.chain[i].seq() == 1))
                .max_by(|&a, &b| height[a].cmp(&height[b]).then((self.chain[b].created_at, self.chain[b].id).cmp(&(self.chain[a].created_at, self.chain[a].id))));
            match best {
                Some(i) => {
                    path.push(i);
                    cur = Some(i);
                }
                None => break,
            }
        }
        path
    }

    /// Whether entry `i` is extended: an event by the other seat, stored or held, descends from it.
    fn extended(&self, i: usize) -> bool {
        self.extends(&self.chain[i].id, self.chain[i].seat)
    }

    /// Whether an event by the seat other than `seat` — a link or a meta, stored or held — descends from `id` (through
    /// either seat's).
    fn extends(&self, id: &[u8; 32], seat: u8) -> bool {
        let mut frontier = vec![*id];
        let mut seen = 0;
        while let Some(x) = frontier.pop() {
            seen += 1;
            if seen > self.chain.len() + self.metas.len() + self.held.len() + 1 {
                break;
            }
            let children = self.chain.iter().filter(|e| *e.prev() == x && e.seq() > 1).chain(self.metas.iter().filter(|m| *m.prev() == x)).map(|e| (e.id, e.seat));
            for (cid, cseat) in children.chain(self.held.iter().filter(|h| h.prev == x).map(|h| (h.id, h.seat))) {
                if cseat != seat {
                    return true;
                }
                frontier.push(cid);
            }
        }
        false
    }

    /// Removes entry `id` and everything descending from it, with the metas at those positions (as a Rebuild that
    /// never stored them would hold them).
    fn remove_subtree(&mut self, id: [u8; 32]) {
        let mut gone = vec![id];
        let mut i = 0;
        while i < gone.len() {
            let g = gone[i];
            gone.extend(self.chain.iter().filter(|e| *e.prev() == g && e.seq() > 1).map(|e| e.id));
            i += 1;
        }
        self.chain.retain(|e| !gone.contains(&e.id));
        self.metas.retain(|m| !gone.contains(m.prev()));
    }

    /// Whether `e` may join the events its author has at its seq — at most MAX_SIBLINGS, in tiers: every one the other
    /// seat extended (a link or a meta of its below it; bounded by that seat), then the ones a decision names (a
    /// resignation at it, an abort at it in the early window; `pins`: Rebuild's, named before the twins arrive), then
    /// the rest, lowest ids first within a tier — evicting the ones it displaces. So a seat's twins can't push out a
    /// node carrying its resignation or decline, and its decisions can't lift the cap (one kept pinned twin still
    /// carries a decision of that seat).
    fn push_out(&mut self, o: Out) {
        match self.out.iter_mut().find(|x| x.id == o.id) {
            Some(x) => x.since = x.since.min(o.since),
            None => self.out.push(o),
        }
        let mut mine: Vec<usize> = (0..self.out.len()).filter(|&i| self.out[i].seat == o.seat).collect();
        if mine.len() > MAX_HELD {
            sort_by(&mut mine, |&a, &b| (self.out[a].seq, self.out[a].id) < (self.out[b].seq, self.out[b].id));
            let gone = self.out[mine[MAX_HELD]].id;
            self.out.retain(|x| x.id != gone);
        }
    }

    fn admit(&mut self, e: &Ev, pins: &[[u8; 32]], clock: u64) -> bool {
        let decided = |g: &Game, i: usize| {
            pins.contains(&g.chain[i].id)
                || g.metas.iter().any(|m| *m.prev() == g.chain[i].id && (matches!(m.p.body, Body::Resign { .. }) || (matches!(m.p.body, Body::Abort { .. }) && g.before_inviters_first(i))))
        };
        let sib: Vec<usize> = (0..self.chain.len()).filter(|&i| self.chain[i].seat == e.seat && self.chain[i].seq() == e.seq()).collect();
        if sib.len() < MAX_SIBLINGS {
            return true;
        }
        let tier = |ext: bool, dec: bool| if ext { 0u8 } else if dec { 1 } else { 2 };
        let mut all: Vec<(u8, [u8; 32])> = sib.iter().map(|&i| (tier(self.extended(i), decided(self, i)), self.chain[i].id)).collect();
        all.push((tier(self.extends(&e.id, e.seat), pins.contains(&e.id)), e.id));
        sort_by(&mut all, |a, b| a < b);
        let ext = all.iter().filter(|x| x.0 == 0).count();
        let keep: Vec<[u8; 32]> = all.iter().enumerate().filter(|(k, x)| x.0 == 0 || *k < MAX_SIBLINGS.max(ext)).map(|(_, x)| x.1).collect();
        // Past the cap (a modified author's flood) devices can keep different twins as the extensions arrive: mark
        // it, so HELD sends the host to the Rebuild that agrees.
        self.lost = true;
        if !keep.contains(&e.id) {
            self.push_out(Out { id: e.id, seat: e.seat, seq: e.seq(), since: clock });
            return false;
        }
        for (_, id) in all.iter().filter(|x| !keep.contains(&x.1) && x.1 != e.id) {
            self.push_out(Out { id: *id, seat: e.seat, seq: e.seq(), since: clock });
            self.remove_subtree(*id);
        }
        true
    }

    // ---- replay ------------------------------------------------------------------------------------------------

    fn start(&self, sec: &Secrets, accept: usize) -> Result<Live> {
        let d = Deal::new(sec.deck, &self.rules);
        let starter = match self.o.first {
            0 => d.coin(),
            f => f - 1,
        };
        let racks = [&d.opening[starter as usize][..], &d.opening[1 - starter as usize][..]];
        let game = rules::Game::new(self.rules.clone(), racks).map_err(|_| Error::RulesReject)?;
        Ok(Live { path: vec![accept], deal: d, starter, game, clock: Clock::new(&self.o.tc), turns: Vec::new(), ended: false, claim: None })
    }

    /// The earliest the mover at the head of `live` can be out of time (had it received the answered event at once): a
    /// claim before it is none.
    fn earliest_deadline(&self, live: &Live) -> Option<u64> {
        let tc = &self.o.tc;
        if !tc.timed() || live.ended {
            return None;
        }
        Some(after(self.anchor(&self.chain[live.answered()]), live.clock.allowance(tc, live.mover() as usize)))
    }

    /// What the mover's Turn `e` at the head of `live` is charged (ms), and whether it is late: signed after its
    /// deadline.
    fn charge(&self, live: &Live, e: &Ev) -> (u64, bool) {
        let tc = &self.o.tc;
        let (Body::Turn { received, .. } | Body::End { received }) = &e.p.body else { return (0, false) };
        if !tc.timed() {
            return (0, false);
        }
        let charge = e.t().saturating_sub(self.basis(&self.chain[live.answered()], live.mover(), *received));
        (charge, charge.min(i64::MAX as u64) as i64 > live.clock.allowance(tc, live.mover() as usize))
    }

    /// Applies chain entry `i` (a Turn at the branch's next seq). Returns whether its words stay unchecked.
    fn step(&self, live: &mut Live, i: usize, words: WordMode) -> Result<bool> {
        let e = &self.chain[i];
        let answered = &self.chain[live.answered()];
        if e.seq() != answered.seq() + 1 || *e.prev() != answered.id || live.ended {
            return Err(Error::OutOfOrder);
        }
        let mover = live.mover();
        let tc = &self.o.tc;
        let (received, play) = match &e.p.body {
            Body::Turn { received, mv, returned, choice } => (received, Some((mv, returned, choice))),
            // The scoreless end, in place of a move.
            Body::End { received } => (received, None),
            _ => return Err(Error::Illegal),
        };
        need(e.seat == mover && e.created_at.saturating_add(SLACK_S) >= answered.created_at)?;
        // A receipt only where it means something (one encoding per move): in a timed game, answering the opponent,
        // no later than the Turn stating it.
        need(*received == 0 || (tc.timed() && answered.seat != mover))?;
        need(*received <= e.t().saturating_add(FUTURE_MS))?;
        let (charge, _) = self.charge(live, e);
        let mut clock = live.clock;
        // A move after its deadline still continues the game (unless a claim came first: live()), its bank spent.
        if !clock.charge(tc, mover as usize, charge) {
            clock.exhaust(mover as usize);
        }
        let Some((mv, returned, choice)) = play else {
            // The scoreless end: the rules check the run (rules Game::claim_end); scores stand.
            live.game.claim_end(mover ^ live.starter).map_err(|_| Error::RulesReject)?;
            live.clock = clock;
            live.path.push(i);
            live.ended = true;
            return Ok(false);
        };
        let n = match mv {
            Move::Place { .. } => {
                need(returned.is_empty())?;
                mv.placed()
            }
            Move::Exchange { count } => {
                need(returned.len() == *count as usize && returned.windows(2).all(|w| w[0] <= w[1]))?;
                *count as usize
            }
            Move::Pass => {
                need(returned.is_empty())?;
                0
            }
        };
        // The bag after this move: an exchange's tiles go back after its draw, or before it under a return-first rule.
        let mut deal = live.deal.clone();
        let returns_first = self.rules.ruleset().exchange.returns_first();
        if returns_first {
            deal.put_back(returned, e.seq());
        }
        // Even luck's choice of block, unverified (the drawer's page picks it); a 1 where there's nothing to choose is
        // Illegal (a structural check: rules::Rules::may_choose).
        let open = self.rules.may_choose(n, deal.bag.len());
        need(!*choice || open)?;
        let other = if open { core::mem::take(&mut deal.blocks(n, true)[!*choice as usize]) } else { Vec::new() };
        let drawn = deal.draw(n, *choice);
        if !returns_first {
            deal.put_back(returned, e.seq());
        }
        let (lexicon, required) = match words {
            WordMode::Trust => (None, false),
            WordMode::Now(l, r) => (l, r),
            WordMode::Recheck(l) => (e.unchecked.then_some(l), false),
        };
        let is_place = matches!(mv, Move::Place { .. });
        if is_place && lexicon.is_none() && required {
            return Err(Error::Missing);
        }
        let played = live.game.play(mover ^ live.starter, mv, &drawn, returned, lexicon).map_err(|_| Error::RulesReject)?;
        let unchecked = match words {
            WordMode::Trust => e.unchecked,
            WordMode::Now(l, _) => is_place && l.is_none(),
            WordMode::Recheck(_) => false,
        };
        live.deal = deal;
        live.clock = clock;
        let word = played.words.first().map_or(Vec::new(), |w| main_word(&self.rules, w));
        live.turns.push(TurnRec { seat: mover, mv: mv.clone(), drawn, returned: returned.clone(), score: played.score, word, created_at: e.created_at, received: *received, id: e.id, choice: *choice, other });
        live.path.push(i);
        live.ended = live.game.ended().is_some();
        Ok(unchecked)
    }

    /// Replays `path` (chain indices from the Accept); stops at the first entry that fails, with its error.
    fn replay(&self, sec: &Secrets, path: &[usize], words: WordMode) -> Result<(Live, Option<(usize, Error)>)> {
        let mut live = self.start(sec, *path.first().ok_or(Error::Missing)?)?;
        for &i in &path[1..] {
            if let Err(e) = self.step(&mut live, i, words) {
                return Ok((live, Some((i, e))));
            }
        }
        Ok((live, None))
    }

    /// Whether position `i` comes before the inviter's first Turn: everything up to it is the taker's (its Accept, and
    /// its opening move when it starts).
    fn before_inviters_first(&self, i: usize) -> bool {
        self.chain[i].seat == B && self.chain[i].seq() <= 2
    }

    /// The final end the aborts decide, wherever they sit in the tree, as (position, end): the lowest position whose
    /// aborts end the game (abort_at).
    fn abort_end(&self) -> Option<(usize, End)> {
        let parent = self.parents();
        let mut best: Option<(usize, End)> = None;
        for m in self.metas.iter().filter(|m| matches!(m.p.body, Body::Abort { .. })) {
            let Some(x) = self.find(m.prev()) else { continue };
            let key = |i: usize| (self.chain[i].seq(), self.chain[i].id);
            if best.is_some_and(|(b, _)| key(b) <= key(x)) {
                continue;
            }
            if let Some(end) = self.abort_at(x, &parent) {
                best = Some((x, end));
            }
        }
        best
    }

    /// The end the aborts at position `x` give (each seat's: one per position, the earliest signed; withdrawn once that
    /// seat played on past `x` and was answered): both seats' end the game with no result; before the inviter's first
    /// Turn either one alone does — a decline or withdrawal, a loss for that seat, or the inviter's surplus or
    /// switched, no result (beating the taker's abort there). No claim bars an abort here: a modified mover could date
    /// its abort before any claim, and an honest one doesn't sign one once out of time (Declare) — so an inviter that
    /// never moved turning the Accept away beats a claim it hadn't seen yet (the game was never played), and an abort
    /// the claimant itself proposed earlier can still be agreed to (withdrawing it by the claim would let an agreeing
    /// seat revive an agreed abort by claiming at it).
    fn abort_at(&self, x: usize, parent: &[Option<usize>]) -> Option<End> {
        let pos = &self.chain[x];
        // Each seat's abort here: its reason, and whether it falls in the early window (before the inviter's first
        // Turn). A seat keeps one abort of each kind here: "end now" (reason 3) and the rest.
        let by = |s: u8, end_now: bool| {
            self.metas.iter().find_map(|m| match m.p.body {
                Body::Abort { reason } if m.seat == s && *m.prev() == pos.id && (reason == 3) == end_now && !self.played_on(s, pos.seq(), parent) => {
                    Some((reason, self.before_inviters_first(x)))
                }
                _ => None,
            })
        };
        // Ending now with scores standing (reason 3) agrees only with the same, and is never a decline.
        if by(A, true).is_some() && by(B, true).is_some() {
            return Some(End::AgreedEnd);
        }
        // Once both seats aborted here, the position yields their agreement or, either withdrawn, nothing — never a
        // one-sided decline (both played on).
        let any = |s: u8| self.metas.iter().any(|m| matches!(m.p.body, Body::Abort { reason } if reason != 3) && m.seat == s && *m.prev() == pos.id);
        if any(A) && any(B) && (by(A, false).is_none() || by(B, false).is_none()) {
            return None;
        }
        match (by(A, false), by(B, false)) {
            // Only ever before the inviter's first Turn (checked on arrival); a closed window leaves it a proposal.
            (Some((r, true)), _) if r != 0 => Some(End::Void(r)),
            (Some(_), Some(_)) => Some(End::Abort(None)),
            (Some((_, true)), None) => Some(End::Abort(Some(A))),
            (None, Some((_, true))) => Some(End::Abort(Some(B))),
            _ => None,
        }
    }

    /// Whether seat `s` played on beyond depth `seq` and the other seat answered it, on any branch: an event of the
    /// other seat extending one of `s`'s past `seq` + 1 (DESIGN §4: an event is final once the opponent's next event
    /// extends it). It withdraws `s`'s aborts at depth `seq`: a stale proposal can't be accepted later, and a void
    /// can't follow an answered first Turn — while nothing the seat signs alone revives a game the aborts ended.
    fn played_on(&self, s: u8, seq: u32, parent: &[Option<usize>]) -> bool {
        self.chain.iter().zip(parent).any(|(f, p)| f.seat != s && f.seq() > seq + 1 && p.is_some_and(|e| self.chain[e].seat == s))
    }

    /// Whether this player may claim the mover's timeout at the head of `live` now: it's waiting, nothing claimed yet,
    /// and past the deadline as this device sees it — judged on the second a claim signed now would carry, and never
    /// before the mover could first be out of time (else claim_at() ignores it).
    fn claimable(&self, live: &Live, now: u64) -> bool {
        let signed = (now / 1000).saturating_mul(1000);
        live.mover() != self.me && live.claim.is_none() && self.deadline(live).is_some_and(|d| signed > d) && self.earliest_deadline(live).is_some_and(|d| signed > d)
    }

    /// The earliest claim at `path[k]`, the head of `live` (its signing time, ms): by the waiting seat, signed after
    /// the mover could first be out of time — lapsed once the claimant has a later event on the path (it played on).
    fn claim_at(&self, live: &Live, path: &[usize], k: usize) -> Option<u64> {
        let d = self.earliest_deadline(live)?;
        let (head, mover) = (self.chain[path[k]].id, live.mover());
        if path[k + 1..].iter().any(|&j| self.chain[j].seat != mover) {
            return None;
        }
        self.metas.iter().filter(|m| matches!(m.p.body, Body::Claim) && m.seat != mover && *m.prev() == head && m.t() > d).map(|m| m.t()).min()
    }

    /// The earliest resignation (seq, created_at, id) — its position, as an end: a concession of a claim is the
    /// conceder's timeout.
    fn resignation(&self) -> Option<(usize, End)> {
        let m = self.metas.iter().filter(|m| matches!(m.p.body, Body::Resign { .. })).min_by_key(|m| (m.seq(), m.created_at, m.id))?;
        let end = match m.p.body {
            Body::Resign { reason: 1 } => End::Timeout(m.seat),
            _ => End::Resign(m.seat),
        };
        Some((self.find(m.prev())?, end))
    }

    /// The branch the game is played on (branch(): cut at the earliest final decision, else the canonical one),
    /// replayed as stored, with the end its metas give it — a function of signed events only (DESIGN §7: no
    /// `now`-dependent result): on it a claim at a position ends it there unless a Turn at that position (on any
    /// branch) was in time or signed before the claim — a standing claim, provisional until the mover concedes.
    fn live(&self, sec: &Secrets) -> Result<Option<(Live, Option<End>)>> {
        let (path, end) = self.branch()?;
        let Some(&first) = path.first() else { return Ok(None) };
        let mut live = self.start(sec, first)?;
        // An agreed end now is final at its position, whatever claim stands before it: the scores there stand.
        let agreed = end == Some(End::AgreedEnd);
        for k in 0..path.len() {
            let claim = if agreed { None } else { self.claim_at(&live, &path, k).filter(|&c| self.claim_stands(&live, path[k], c)) };
            let Some(&i) = path.get(k + 1).filter(|_| claim.is_none()) else {
                live.claim = claim;
                break;
            };
            // Stored entries were validated on arrival; a replay that fails means the state is corrupt.
            self.step(&mut live, i, WordMode::Trust).map_err(|_| Error::Malformed)?;
        }
        if agreed && !live.ended {
            live.game.agree_end();
            live.ended = true;
        }
        Ok(Some((live, end)))
    }

    /// The branch the game is played on, with the final end its metas give it (see live()): resignations and abort
    /// agreements are final (DESIGN §6), so the branch is cut at the earliest one's position — a final abort only when
    /// strictly earlier than any resignation —, else it's the canonical one. Nothing past the cut counts: not a rules
    /// end, an END or a move a second device made after the resignation.
    fn branch(&self) -> Result<(Vec<usize>, Option<End>)> {
        let resign = self.resignation();
        Ok(match (self.abort_end(), resign) {
            (Some((x, end)), r) if r.is_none_or(|(y, _)| self.chain[x].seq() < self.chain[y].seq()) => (self.path_to(x)?, Some(end)),
            (_, Some((y, end))) => (self.path_to(y)?, Some(end)),
            _ => (self.canonical(), None),
        })
    }

    /// The ids on the branch shown: what an own event can roll back from.
    fn shown(&self) -> Vec<[u8; 32]> {
        self.branch().map(|(b, _)| b.iter().map(|&i| self.chain[i].id).collect()).unwrap_or_default()
    }

    /// Whether claim `c` (its signing time) at position `x`, the head of `live`, stands: no Turn at `x` — on any branch
    /// — was signed in time or before it.
    fn claim_stands(&self, live: &Live, x: usize, c: u64) -> bool {
        let id = self.chain[x].id;
        self.chain.iter().filter(|e| *e.prev() == id && e.seq() > 1).all(|e| self.charge(live, e).1 && e.t() > c)
    }

    /// The receipt the next own Turn states for the event it answers: the earliest this player is known to have had
    /// it, else 0 (unknown, e.g. restored from relays: charged from t_prev + G); 0 for its own event and untimed games.
    fn received_at(&self, answered: &Ev) -> u64 {
        if answered.seat == self.me || !self.o.tc.timed() {
            return 0;
        }
        self.first_receipt(answered).unwrap_or(0)
    }

    /// The earliest this player is known to have had the opponent's event `e` (ms): this device's receipt, its own
    /// acks, and its own answer to it (signed then, stating its receipt). For what this player signs (received_at,
    /// acks) and the clock it's shown — never for a result.
    fn first_receipt(&self, e: &Ev) -> Option<u64> {
        let mut best = self.ack_of(e);
        let mut take = |t: u64| {
            if t != 0 {
                best = Some(best.map_or(t, |b| b.min(t)));
            }
        };
        take(e.received);
        for x in self.chain.iter().filter(|x| *x.prev() == e.id && x.seat != e.seat) {
            take(x.t());
            if let Body::Turn { received, .. } | Body::End { received, .. } = x.p.body {
                take(received);
            }
        }
        best
    }

    /// The mover's deadline (ms) at the head of `live`, as this device sees it.
    fn deadline(&self, live: &Live) -> Option<u64> {
        let tc = &self.o.tc;
        if !tc.timed() || live.ended {
            return None;
        }
        let answered = &self.chain[live.answered()];
        let mover = live.mover();
        let anchor = self.anchor(answered);
        let from = if mover == self.me || answered.seat == mover {
            // The mover's basis as its Turn will state it (its earliest known receipt; unknown: t_prev + G).
            self.basis(answered, mover, self.received_at(answered))
        } else {
            // The waiting side (DESIGN §7): the mover's ack, else this player's first relay OK of its move (Published,
            // or a fetch of it) — the clock it may claim by; a claim before the mover's own receipt-based deadline is
            // beaten by the move it's answered with. With neither, no relay is known to hold the move: no clock to
            // claim by.
            self.ack_of(answered).or((answered.received != 0).then_some(answered.received))?.max(anchor)
        };
        Some(after(from, live.clock.allowance(tc, mover as usize)))
    }

    /// How the game ended, if it did (see live() for the order): a function of signed events only.
    fn terminal(&self, live: &Live, end: Option<End>) -> Option<Terminal> {
        let (end, provisional) = if live.ended {
            let end = match live.game.ended() {
                Some(rules::Ended::Claimed(s)) => End::Claimed(s ^ live.starter),
                Some(rules::Ended::Agreed) => End::AgreedEnd,
                Some(rules::Ended::TurnCap) => End::Cap,
                _ => End::Rules,
            };
            (end, false)
        } else if let Some(e) = end {
            (e, false)
        } else if live.claim.is_some() {
            // Claimed, not yet conceded: a Turn the mover signed in time can still arrive.
            (End::Timeout(live.mover()), true)
        } else {
            return None;
        };
        let by_seat = |s: [i32; 2]| if live.starter == A { s } else { [s[1], s[0]] };
        let mut scores = by_seat(live.game.scores());
        let mut komi = 0i64;
        let scores_stand = matches!(end, End::Rules | End::Claimed(_) | End::AgreedEnd | End::Cap);
        if scores_stand
            && let Some(o) = live.game.outcome()
        {
            scores = by_seat(o.scores);
            komi = o.komi_halves as i64;
        }
        // Komi goes to the second player, the Offer's handicap to the taker (DESIGN §6b: outside the ruleset, so
        // everything calibrated per ruleset stays shared).
        let komi_a = if live.starter == A { -komi } else { komi };
        let margin = if scores_stand { 2 * (scores[0] as i64 - scores[1] as i64) + komi_a - self.o.handicap as i64 } else { 0 };
        let winner = match end {
            // A margin of 0 is a tie: ties stand (DESIGN §2; komi decides who is favoured, nothing breaks a tie).
            End::Rules | End::Claimed(_) | End::AgreedEnd | End::Cap => {
                match margin.signum() {
                    1 => Some(A),
                    -1 => Some(B),
                    _ => None,
                }
            }
            End::Resign(s) | End::Timeout(s) | End::Abort(Some(s)) => Some(1 - s),
            End::Abort(None) | End::Void(_) => None,
        };
        Some(Terminal { end, winner, scores, margin, provisional })
    }

    // ---- applying events -----------------------------------------------------------------------------------------

    /// Applies any event of this game (ops.rs Apply); a failed apply leaves the state untouched.
    pub fn apply(&mut self, identity: &[u8; 32], now: u64, received: u64, raw: &[u8], words: Option<&Words>, ack_payload: Option<&[u8]>) -> Result<Report> {
        if ack_payload.is_some_and(|p| p.len() > event::MAX_PAYLOAD) {
            return Err(Error::BadLength);
        }
        let inc = Incoming::read(raw)?;
        let offer_state = !self.taker;
        let mut k = self.keys(identity)?;
        k.clock = now;
        let mut r = self.apply_in(&mut k, received, &inc, words)?;
        if r.new && !r.held && is_link(r.ty) {
            self.settle(&mut k, words, &mut r);
        }
        r.new_game = offer_state && self.taker;
        if let Some(payload) = ack_payload.filter(|_| received != 0) {
            let mut ids: Vec<[u8; 32]> = r.settled.iter().filter(|s| s.1 != self.me).map(|s| s.0).collect();
            if r.new && !r.held && r.seat != self.me {
                ids.insert(0, r.id);
            }
            for id in ids {
                // An event whose receipt this player can't know (held by a restore) isn't acked: never a guess.
                match self.ack(identity, now, &id, payload) {
                    Ok(a) => r.acks.push(a.json),
                    Err(Error::Missing) => {}
                    Err(e) => return Err(e),
                }
            }
        }
        Ok(r)
    }

    /// After signing own link `id`: an opponent event held for it (it arrived first: another device of this player
    /// published the same event) is applied now (what the caps push out dated `now`).
    fn settle_own(&mut self, identity: &[u8; 32], now: u64, id: &[u8; 32], words: Option<&Words>) {
        if self.held.iter().any(|h| h.prev == *id)
            && let Ok(mut k) = self.keys(identity)
        {
            k.clock = now;
            self.settle(&mut k, words, &mut Report::default());
        }
    }

    /// Applies held events whose parent has arrived, until none has.
    fn settle(&mut self, k: &mut Keys, words: Option<&Words>, r: &mut Report) {
        loop {
            let (ready, rest): (Vec<Held>, Vec<Held>) = core::mem::take(&mut self.held).into_iter().partition(|h| self.find(&h.prev).is_some());
            self.held = rest;
            if ready.is_empty() {
                break;
            }
            for h in ready {
                // Refused once its parent is known: dropped and reported (Report::refused). Its date was checked on
                // arrival.
                let stored = core::mem::replace(&mut k.stored, true);
                let res = Incoming::read(&h.raw).and_then(|inc| self.apply_in(k, h.received, &inc, words));
                k.stored = stored;
                match res {
                    Ok(x) => {
                        if x.new && !x.held {
                            r.settled.push((x.id, x.seat, x.ty, x.seq));
                        }
                        r.rolled_back.extend(x.rolled_back);
                        r.unchecked |= x.unchecked;
                    }
                    Err(e @ (Error::Illegal | Error::RulesReject)) => {
                        r.refused.push((h.id, e));
                    }
                    // Turned away for now (a fork past the cap without the word list): only a Rebuild brings it back,
                    // and only one given it clears HELD.
                    Err(Error::Missing) => {
                        self.lost = true;
                        self.push_out(Out { id: h.id, seat: h.seat, seq: h.seq, since: h.since });
                    }
                    Err(_) => {}
                }
            }
        }
        // Rebuild reads only `refused`.
        if k.quiet {
            return;
        }
        let after = self.shown();
        r.rolled_back.retain(|id| !after.contains(id));
    }

    fn apply_in(&mut self, k: &mut Keys, received: u64, inc: &Incoming, words: Option<&Words>) -> Result<Report> {
        if inc.ev.kind != event::KIND {
            return Err(Error::Malformed);
        }
        let author = inc.ev.pubkey;
        // An Offer state meets a taker: this Accept starts its game.
        let candidate = !self.taker && author != self.keys[A as usize];
        let seat = if author == self.keys[A as usize] {
            A
        } else if (self.taker && author == self.keys[B as usize]) || candidate {
            B
        } else {
            return Err(Error::OutOfOrder);
        };
        // An own event at an Offer state belongs to one of its games (route it by its p tag, or fetch that Accept).
        if !self.taker && seat == A {
            return Err(Error::Missing);
        }
        let recipient = self.keys[1 - seat as usize];
        // The inviter key is shared by every game of an Offer: an event to another taker isn't this game's.
        let p_tag = &event::tags(&recipient, None, 0)[0];
        let routed = inc.ev.tags.first().is_some_and(|t| t.len() == 2 && t.iter().zip(p_tag).all(|(a, b)| a[..] == b[..]));
        if !candidate && !routed {
            return Err(Error::OutOfOrder);
        }
        let id = inc.id;
        self.out.retain(|x| x.id != id);
        let mut r = Report { seat, id, ..Report::default() };
        if self.find(&id).is_some() || self.metas.iter().any(|m| m.id == id) {
            // An own event this device signed, now fetched from a relay: there by now (a late stand-in for the relay OK
            // a closed page missed).
            if seat == self.me && received != 0 {
                let me = self.me;
                for e in self.chain.iter_mut().chain(self.metas.iter_mut()).filter(|e| e.id == id && e.seat == me && e.received == 0) {
                    e.received = received;
                }
            }
            return Ok(r);
        }
        if self.held.iter().any(|h| h.id == id) {
            r.held = true;
            return Ok(r);
        }
        let opponent = if candidate { author } else { self.keys[self.other() as usize] };
        let sec = self.secrets_with(k, &opponent)?;
        // Every event of a game is its module's (DESIGN §4): another version's body is no event of this game.
        let body = inc.body(&sec.conv)?;
        let p = Parsed::decode(&body).map_err(|_| Error::Malformed)?;
        let reference = match &p.body {
            Body::Ack { reference, .. } => Some(*reference),
            _ => None,
        };
        let spec = Spec { kind: event::KIND, created_at: inc.ev.created_at, other: &recipient, conv: &sec.conv, reference: reference.as_ref(), body: &body };
        if !inc.canonical(&spec)? {
            return Err(Error::Malformed);
        }
        r.ty = p.ty();
        r.seq = p.seq;
        if candidate && r.ty != ty::ACCEPT {
            // A taker's events before its Accept reached this Offer state: fetch the Accept.
            return Err(if matches!(p.body, Body::Note { .. } | Body::Ack { .. }) { Error::OutOfOrder } else { Error::Missing });
        }
        match p.body {
            Body::Note { payload } => {
                r.app = payload;
                r.new = true;
                return Ok(r);
            }
            Body::Ack { reference, received, payload } => {
                // A receipt can't postdate the ack stating it, and an ack from the future waits like any event.
                ahead(k, inc.ev.created_at.saturating_mul(1000))?;
                // A receipt no later than the ack stating it (else it's no receipt: Malformed, which the host ignores —
                // acks aren't chain events). No lower bound: honest clocks differ by seconds, and no result reads it.
                if received == 0 || received > inc.ev.created_at.saturating_mul(1000).saturating_add(FUTURE_MS) {
                    return Err(Error::Malformed);
                }
                r.app = payload;
                r.ack = Some((reference, received));
                r.new = true;
                self.record_ack(reference, seat, received);
                return Ok(r);
            }
            _ => {}
        }
        let before = if k.quiet { Vec::new() } else { self.shown() };
        // An own event (another device's) fetched now was on a relay by now: a late, lenient stand-in for its first
        // relay OK, which Published (the earliest wins) improves on the publishing device.
        let mut e = Ev { id, seat, created_at: inc.ev.created_at, sig: inc.sig, body, p, received, unchecked: false };
        ahead(k, e.t())?;
        match &e.p.body {
            Body::Accept { identity: who, attestation, terms } => {
                need(seat == B && e.seq() == 1 && *e.prev() == self.offer_id && *who != self.o.identity)?;
                // Within the Offer's life, and no older than the inviter's catch-up window (`since: created − 1 h`,
                // SLACK_S): an Accept dated earlier isn't this Offer's.
                need(e.created_at <= self.o.expires && e.created_at.saturating_add(SLACK_S) >= self.o.created)?;
                event::check_attestation(who, attestation, 1, &self.offer_id, &author)?;
                self.start(&sec, 0)?;
                r.app = terms.clone();
                if !self.admit(&e, &k.pins, k.clock) {
                    return Ok(r);
                }
                if candidate {
                    self.keys[B as usize] = author;
                    self.taker = true;
                }
                self.chain.push(e);
            }
            Body::Turn { .. } | Body::End { .. } => {
                need(e.seq() >= 2)?;
                let Some(parent) = self.find(e.prev()) else {
                    self.hold(inc, received, k.clock, &e, k.quiet)?;
                    r.held = true;
                    r.new = true;
                    return Ok(r);
                };
                need(e.seq() == self.chain[parent].seq() + 1)?;
                let mut live = match k.live.iter().find(|(id, _)| id == e.prev()) {
                    Some((_, l)) => l.light(parent),
                    None => {
                        let path = self.path_to(parent)?;
                        let (live, failed) = self.replay(&sec, &path, WordMode::Trust)?;
                        if failed.is_some() {
                            return Err(Error::Malformed);
                        }
                        if k.live.len() == 4 {
                            k.live.remove(0);
                        }
                        k.live.push((*e.prev(), live.light(0)));
                        live
                    }
                };
                self.chain.push(e);
                let lexicon = words.and_then(|w| w.lexicon(&self.rules));
                let checked = self.step(&mut live, self.chain.len() - 1, WordMode::Now(lexicon.as_ref(), false));
                e = self.chain.pop().ok_or(Error::Malformed)?;
                e.unchecked = checked?;
                r.unchecked = e.unchecked;
                // The notification's word and score (an END has none): checked or not — the service worker shows it
                // before any check, guarded by the app's own length and blocklist checks (DESIGN §5), as View does.
                if let Some(t) = live.turns.last().filter(|_| matches!(e.p.body, Body::Turn { .. })) {
                    r.score = t.score;
                    r.word = t.word.clone();
                }
                // Past the cap, which plays count mustn't depend on a word list this device lacks: decide only with
                // every play's words known (status 11: retry once the list is loaded and Check has run).
                let twins = || self.chain.iter().filter(|x| x.seat == e.seat && x.seq() == e.seq());
                if twins().count() >= MAX_SIBLINGS && (e.unchecked || twins().any(|x| x.unchecked)) {
                    k.capped = true;
                    return Err(Error::Missing);
                }
                if !self.admit(&e, &k.pins, k.clock) {
                    return Ok(r);
                }
                if k.live.len() == 4 {
                    k.live.remove(0);
                }
                k.live.push((e.id, live.light(0)));
                self.chain.push(e);
            }
            Body::Resign { .. } | Body::Abort { .. } | Body::Claim => {
                need(e.seq() >= 2)?;
                let Some(at) = self.find(e.prev()) else {
                    self.hold(inc, received, k.clock, &e, k.quiet)?;
                    r.held = true;
                    r.new = true;
                    return Ok(r);
                };
                need(e.seq() == self.chain[at].seq() + 1)?;
                // Surplus and switched: the inviter's, before its first Turn; end now (3): either seat's once the
                // inviter has moved.
                if let Body::Abort { reason } = e.p.body {
                    need(reason == 0 || (reason == 3 && !self.before_inviters_first(at)) || (matches!(reason, 1 | 2) && seat == A && self.before_inviters_first(at)))?;
                }
                if !self.meta(e, !k.quiet, k.clock) {
                    return Ok(r);
                }
            }
            _ => return Err(Error::Malformed),
        }
        r.new = true;
        if k.quiet {
            return Ok(r);
        }
        let after = self.shown();
        r.rolled_back = before.into_iter().filter(|id| !after.contains(id) && self.chain.iter().any(|e| e.id == *id && e.seat == self.me)).collect();
        Ok(r)
    }

    /// Holds `e`, whose parent (a meta's position) hasn't arrived — a lost push, out-of-order relays, another branch —
    /// until it does, if it's no further than MAX_HELD past the canonical head; else Missing, stored nowhere.
    fn hold(&mut self, inc: &Incoming, received: u64, clock: u64, e: &Ev, rebuilding: bool) -> Result<()> {
        let head = self.canonical().last().map_or(1, |&h| self.chain[h].seq());
        // A Rebuild keeps what it was given whatever the distance (the cap still keeps the lowest seqs): the host
        // counts it fetched.
        if !rebuilding && e.seq() > head + MAX_HELD as u32 {
            return Err(Error::Missing);
        }
        self.keep_held(Held { raw: inc.raw.to_vec(), received, since: clock, id: e.id, seat: e.seat, seq: e.seq(), prev: *e.prev() });
        Ok(())
    }

    fn keep_held(&mut self, h: Held) {
        let seat = h.seat;
        self.held.push(h);
        let mut mine: Vec<usize> = (0..self.held.len()).filter(|&i| self.held[i].seat == seat).collect();
        if mine.len() > MAX_HELD {
            sort_by(&mut mine, |&a, &b| (self.held[a].seq, self.held[a].id) < (self.held[b].seq, self.held[b].id));
            let gone = &self.held[mine[MAX_HELD]];
            let gone = (gone.id, gone.seq, gone.since);
            self.push_out(Out { id: gone.0, seat, seq: gone.1, since: gone.2 });
            let gone = gone.0;
            self.held.retain(|x| x.id != gone);
            self.lost = true;
        }
    }

    fn record_ack(&mut self, id: [u8; 32], seat: u8, received: u64) {
        match self.acks.iter_mut().find(|a| a.id == id && a.seat == seat) {
            Some(a) => a.received = a.received.min(received),
            None => self.acks.push(Ack { id, seat, received }),
        }
        let stored = |g: &Game, id: &[u8; 32]| g.find(id).is_some() || g.metas.iter().any(|m| m.id == *id);
        let mut stray: Vec<[u8; 32]> = self.acks.iter().filter(|a| a.seat == seat && !stored(self, &a.id)).map(|a| a.id).collect();
        if stray.len() > MAX_STRAY_ACKS {
            sort_by(&mut stray, |a, b| a < b);
            let drop = stray.split_off(MAX_STRAY_ACKS);
            self.acks.retain(|a| a.seat != seat || !drop.contains(&a.id));
        }
    }

    /// Stores a Resign, Abort or Claim (own or the opponent's, already checked at its stored position); false when it
    /// changes nothing. One resignation per seat (the earliest position decides) and one Abort of each kind ("end now"
    /// and the rest) and one Claim per seat and position (the earliest signed). Past MAX_METAS a seat's kind is trimmed
    /// (trim(): what decides something stays), the state marked lost (HELD: the Rebuild that agrees) only when an Abort
    /// that isn't withdrawn went, kept in `out` until given again; with `cap` false (Rebuild) nothing is trimmed until
    /// every meta is in. Metas never touch the chain.
    fn meta(&mut self, m: Ev, cap: bool, clock: u64) -> bool {
        let resign = matches!(m.p.body, Body::Resign { .. });
        let key = |x: &Ev| if resign { (x.seq() as u64, x.created_at, x.id) } else { (0, x.created_at, x.id) };
        // One per kind: an "end now" abort (reason 3) and any other abort are different proposals.
        let end_now = |x: &Ev| matches!(x.p.body, Body::Abort { reason: 3 });
        if let Some(k) = self.metas.iter().position(|x| x.seat == m.seat && x.p.ty() == m.p.ty() && (resign || (x.prev() == m.prev() && end_now(x) == end_now(&m)))) {
            if key(&self.metas[k]) <= key(&m) {
                return false;
            }
            self.metas.remove(k);
        }
        let (seat, kind, id) = (m.seat, m.p.ty(), m.id);
        self.metas.push(m);
        if cap {
            for o in self.trim(seat, kind, clock) {
                self.push_out(o);
                self.lost = true;
            }
        }
        self.metas.iter().any(|x| x.id == id)
    }

    /// Keeps a seat's MAX_METAS metas of `kind` (Aborts, Claims): first the Aborts that decide something — in the early
    /// window, or an agreement's half that stands (the other seat's same-kind Abort at the position, neither withdrawn)
    /// —, then the latest positions, so a seat's flood of its own positions can't push out a decision (whatever the
    /// order: Rebuild trims once, with the whole set). Returns the Aborts it dropped that aren't withdrawn — the only
    /// drops whose outcome can depend on arrival order (a Claim's key is static; a withdrawn Abort decides nothing).
    fn trim(&mut self, seat: u8, kind: u8, clock: u64) -> Vec<Out> {
        let end_now = |x: &Ev| matches!(x.p.body, Body::Abort { reason: 3 });
        let mine: Vec<usize> = (0..self.metas.len()).filter(|&i| self.metas[i].seat == seat && self.metas[i].p.ty() == kind).collect();
        if mine.len() <= MAX_METAS {
            return Vec::new();
        }
        // Each key once (it depends only on the chain and the other seat's metas), one sort.
        let parent = self.parents();
        let mut keyed: Vec<((bool, core::cmp::Reverse<u32>, u64, [u8; 32]), bool)> = mine
            .iter()
            .map(|&i| {
                let m = &self.metas[i];
                let pos = self.find(m.prev());
                let live = |s: u8| pos.is_some_and(|x| !self.played_on(s, self.chain[x].seq(), &parent));
                let pinned = kind == ty::ABORT
                    && (pos.is_some_and(|x| self.before_inviters_first(x))
                        || (live(m.seat) && live(1 - m.seat) && self.metas.iter().any(|o| o.seat != m.seat && o.p.ty() == ty::ABORT && o.prev() == m.prev() && end_now(o) == end_now(m))));
                ((!pinned, core::cmp::Reverse(m.seq()), m.created_at, m.id), kind == ty::ABORT && live(m.seat))
            })
            .collect();
        sort_by(&mut keyed, |a, b| a.0 < b.0);
        let gone: Vec<[u8; 32]> = keyed[MAX_METAS..].iter().map(|k| k.0 .3).collect();
        let decided = self.metas.iter().filter(|x| keyed[MAX_METAS..].iter().any(|k| k.1 && k.0 .3 == x.id));
        let decided = decided.map(|x| Out { id: x.id, seat, seq: x.seq(), since: clock }).collect();
        self.metas.retain(|x| !gone.contains(&x.id));
        decided
    }

}

// ---- this device's events --------------------------------------------------------------------------------------

impl Game {
    /// The canonical branch as live() replays it, its end, and the secrets.
    fn replayed(&self, identity: &[u8; 32]) -> Result<(Secrets, Live, Option<Terminal>)> {
        let sec = self.secrets(identity)?;
        let (live, end) = self.live(&sec)?.ok_or(Error::Missing)?;
        let t = self.terminal(&live, end);
        Ok((sec, live, t))
    }

    /// Clock when a signing time would be no time (now = 0: the host's clock unknown).
    fn signing_clock(&self, now: u64) -> Result<()> {
        if now < 1000 { Err(Error::Clock) } else { Ok(()) }
    }

    fn own_ev(&self, created_at: u64, p: Parsed) -> Ev {
        // An own event's `received` is its first relay OK (Published), or a later fetch of it; 0 until known.
        Ev { id: [0; 32], seat: self.me, created_at, sig: [0; 64], body: p.encode(), p, received: 0, unchecked: false }
    }

    /// Signs `e` (an own chain event or meta, already checked) and stores it.
    fn sign_own(&mut self, sec: &Secrets, mut e: Ev) -> Result<event::Signed> {
        let other = self.keys[self.other() as usize];
        let signed = event::seal(&sec.sk, &Spec { kind: event::KIND, created_at: e.created_at, other: &other, conv: &sec.conv, reference: None, body: &e.body })?;
        (e.id, e.sig) = (signed.id, signed.sig);
        // What this signing pushes out was first held now.
        let clock = e.created_at.saturating_mul(1000);
        if is_link(e.p.ty()) {
            need(self.admit(&e, &[], clock))?;
            self.chain.push(e);
        } else if !self.meta(e, true, clock) {
            return Err(Error::Illegal);
        }
        Ok(signed)
    }

    /// This player's move at the head (ops.rs Move); `dry`: only the checks. Returns the move's score.
    #[allow(clippy::too_many_arguments)]
    pub fn make_move(&mut self, identity: &[u8; 32], now: u64, mv: &Move, returned: &[u8], choice: bool, words: Option<&Words>, dry: bool) -> Result<(u32, Option<event::Signed>)> {
        let (sec, mut live, t) = self.replayed(identity)?;
        self.signing_clock(now)?;
        need(t.is_none_or(|t| t.provisional) && live.mover() == self.me)?;
        if live.path.iter().any(|&i| self.chain[i].unchecked) {
            return Err(Error::Missing);
        }
        let answered = &self.chain[live.answered()];
        if (now / 1000).saturating_add(SLACK_S) < answered.created_at {
            return Err(Error::Clock);
        }
        let mut ret = returned.to_vec();
        sort_by(&mut ret, |a, b| a < b);
        if matches!(mv, Move::Exchange { count } if *count as usize != ret.len()) || (!matches!(mv, Move::Exchange { .. }) && !ret.is_empty()) {
            return Err(Error::RulesReject);
        }
        // No receipt later than the move answering it (another device's ack may carry a fast clock's).
        let received = self.received_at(answered).min(now);
        let p = Parsed { version: event::VERSION, seq: answered.seq() + 1, prev: answered.id, body: Body::Turn { received, mv: mv.clone(), returned: ret, choice } };
        let e = self.own_ev(now / 1000, p);
        need(live.claim.is_none() || !self.charge(&live, &e).1)?;
        // The checks run on an unsigned copy; only a move that passes them is signed.
        let mut g = self.clone();
        g.chain.push(e);
        let lexicon = words.and_then(|w| w.lexicon(&g.rules));
        g.step(&mut live, g.chain.len() - 1, WordMode::Now(lexicon.as_ref(), true))?;
        let score = live.turns.last().map_or(0, |t| t.score);
        if dry {
            return Ok((score, None));
        }
        let e = g.chain.pop().ok_or(Error::Malformed)?;
        let signed = self.sign_own(&sec, e)?;
        self.settle_own(identity, now, &signed.id, words);
        Ok((score, Some(signed)))
    }

    /// Even luck's inputs to this player's move (ops.rs Steer): the two blocks its draw chooses between, the game so
    /// far as a transcript — both players' racks and draws — and the luck key, for the drawer's engine worker only
    /// (DESIGN §6).
    pub fn steer(&self, identity: &[u8; 32], mv: &Move, returned: &[u8]) -> Result<([Vec<u8>; 2], rules::Transcript, [u8; 32])> {
        need(self.rules.ruleset().draw == DrawRule::TwoBlock)?;
        let (_, live, t) = self.replayed(identity)?;
        need(t.is_none_or(|t| t.provisional) && live.mover() == self.me && !live.ended)?;
        let n = match mv {
            Move::Place { .. } => mv.placed(),
            Move::Exchange { count } => *count as usize,
            Move::Pass => 0,
        };
        let mut deal = live.deal.clone();
        if matches!(mv, Move::Exchange { .. }) && self.rules.ruleset().exchange.returns_first() {
            let mut ret = returned.to_vec();
            sort_by(&mut ret, |a, b| a < b);
            deal.put_back(&ret, self.chain[live.answered()].seq() + 1);
        }
        let open = self.rules.may_choose(n, deal.bag.len());
        Ok((deal.blocks(n, open), transcript(&live), deal.luck_key()))
    }

    /// Signs a declaration at the head (ops.rs Declare).
    pub fn declare(&mut self, identity: &[u8; 32], now: u64, what: u8) -> Result<event::Signed> {
        let (sec, live, t) = self.replayed(identity)?;
        self.signing_clock(now)?;
        need(t.is_none_or(|t| t.provisional))?;
        let head = &self.chain[live.answered()];
        if (now / 1000).saturating_add(SLACK_S) < head.created_at {
            return Err(Error::Clock);
        }
        let body = match what {
            0 => Body::Resign { reason: 0 },
            1 | 4 | 5 | 6 => {
                // Declare 1 abort, 4 surplus, 5 switched, 6 end now: ABORT reasons 0, 1, 2, 3.
                let reason = if what == 1 { 0 } else { what - 3 };
                // Ending now with scores standing means nothing before the inviter's first Turn (komi would decide a
                // game nobody played: an abort there is no result).
                need(reason != 3 || !self.before_inviters_first(live.answered()))?;
                // Not by the claimant while its claim stands (an offer the mover could never take), nor by the mover
                // once out of time under it (concede instead); a claim before the mover's own deadline doesn't bar it.
                let out = self.deadline(&live).is_some_and(|d| (now / 1000).saturating_mul(1000) > d);
                let barred = live.claim.is_some() && (live.mover() != self.me || out);
                let early = self.before_inviters_first(live.answered());
                need(!barred && (reason == 0 || reason == 3 || (self.me == A && early)))?;
                Body::Abort { reason }
            }
            // Claim once this device sees the mover out of time (CLAIMABLE); concede only a standing claim and only
            // once this device's own deadline has passed too (before that: move).
            2 => {
                need(self.claimable(&live, now))?;
                Body::Claim
            }
            3 => {
                need(live.claim.is_some() && live.mover() == self.me && self.deadline(&live).is_some_and(|d| (now / 1000).saturating_mul(1000) > d))?;
                Body::Resign { reason: 1 }
            }
            // The scoreless end, in place of a move: a chain link, checked like a move (step) before it's signed.
            7 => {
                need(live.mover() == self.me && live.game.may_claim_end())?;
                if live.path.iter().any(|&i| self.chain[i].unchecked) {
                    return Err(Error::Missing);
                }
                let received = self.received_at(head).min(now);
                let e = self.own_ev(now / 1000, Parsed { version: event::VERSION, seq: head.seq() + 1, prev: head.id, body: Body::End { received } });
                need(live.claim.is_none() || !self.charge(&live, &e).1)?;
                let mut g = self.clone();
                g.chain.push(e);
                let mut l = live;
                g.step(&mut l, g.chain.len() - 1, WordMode::Trust)?;
                let e = g.chain.pop().ok_or(Error::Malformed)?;
                let signed = self.sign_own(&sec, e)?;
                self.settle_own(identity, now, &signed.id, None);
                return Ok(signed);
            }
            _ => return Err(Error::Malformed),
        };
        let e = self.own_ev(now / 1000, Parsed { version: event::VERSION, seq: head.seq() + 1, prev: head.id, body });
        self.sign_own(&sec, e)
    }

    /// Records this player's first relay OK of its own event `id` (ms; ops.rs Published): the waiting side's clock
    /// counts the opponent's time from it (DESIGN §7). The earliest stated stays.
    pub fn published(&mut self, id: &[u8; 32], ms: u64) -> Result<()> {
        let me = self.me;
        let e = self.chain.iter_mut().chain(self.metas.iter_mut()).find(|e| e.id == *id && e.seat == me).ok_or(Error::Missing)?;
        // No relay accepted it before it was signed (less the clock slack Apply allows).
        need(ms != 0 && ms.saturating_add(FUTURE_MS) >= e.t())?;
        e.received = if e.received == 0 { ms } else { e.received.min(ms) };
        Ok(())
    }

    /// Drops an own stored event no relay is known to hold and the opponent hasn't extended or acked (ops.rs Discard),
    /// with the own declarations at its position; returns what went. Not a resignation (final: it goes out), nor a
    /// move a claim against this player would or could stand without (it beats the claim, DESIGN §7).
    pub fn discard(&mut self, identity: &[u8; 32], id: &[u8; 32]) -> Result<Vec<[u8; 32]>> {
        // Its checks replay the game: this player's identity or nothing.
        self.own_sk(identity)?;
        let me = self.me;
        let link = self.find(id);
        let e = match link {
            Some(i) => &self.chain[i],
            None => self.metas.iter().find(|m| m.id == *id).ok_or(Error::Missing)?,
        };
        if e.seat != me {
            return Err(Error::Missing);
        }
        // Not an Accept (an Accept no relay took goes with its whole state: ops.rs Accept).
        need(e.seq() > 1 && !self.extends(id, me))?;
        let gone: Vec<&Ev> = core::iter::once(e).chain(self.metas.iter().filter(|m| link.is_some() && m.prev() == id)).collect();
        let unseen = |x: &Ev| x.received == 0 && !self.acks.iter().any(|a| a.id == x.id && a.seat != me) && !matches!(x.p.body, Body::Resign { .. });
        need(gone.iter().all(|x| unseen(x)))?;
        // Nor a move a decline at it decides (its own: the opponent's would extend it).
        let parents = self.parents();
        need(link.is_none_or(|i| self.abort_at(i, &parents).is_none()))?;
        let ids: Vec<[u8; 32]> = gone.iter().map(|x| x.id).collect();
        let end = |g: &Game| g.replayed(identity).ok().and_then(|(_, _, t)| t);
        let against = |t: Option<Terminal>| t.is_some_and(|t| t.provisional && t.end == End::Timeout(me));
        let before = against(end(self));
        let mut g = self.clone();
        match link {
            Some(_) => g.remove_subtree(*id),
            None => g.metas.retain(|m| m.id != *id),
        }
        let after = end(&g);
        // A claim against this player held here that would stand without it: it beats the claim (DESIGN §7).
        need(before || !against(after))?;
        // A declaration that decides the game (the second half of an agreement, a decline) is final, as a resignation:
        // it goes out.
        let with = end(self).filter(|t| !t.provisional);
        need(link.is_some() || with.is_none_or(|w| after.is_some_and(|t| !t.provisional && t.end == w.end)))?;
        // Nor one still to come: a claim signed at the earliest it could beat what's left — at the position the event
        // answers, just after the deadline (a late event: in its signing second), or at the one the branch shown without it
        // answers at its seq, just after the deadline — standing without it and not with it.
        if let Some(i) = link.filter(|_| self.o.tc.timed()) {
            let e = &self.chain[i];
            let mut at = vec![*e.prev()];
            if let Ok((path, _)) = g.branch() {
                at.extend(path.iter().map(|&x| g.chain[x].id).filter(|x| *x != *e.prev()).find(|x| g.find(x).is_some_and(|k| g.chain[k].seq() + 1 == e.seq())));
            }
            let sec = self.secrets(identity)?;
            for x in at {
                let Some(k) = self.find(&x) else { continue };
                let (live, err) = self.replay(&sec, &self.path_to(k)?, WordMode::Trust)?;
                let Some(d) = self.earliest_deadline(&live).filter(|_| err.is_none() && live.mover() == me) else { continue };
                // An in-time move beats every claim; a late one those signed in its second or later.
                let c = if x == *e.prev() && self.charge(&live, e).1 { d.max(e.t().saturating_sub(1)) } else { d };
                let p = Parsed { version: event::VERSION, seq: self.chain[k].seq() + 1, prev: x, body: Body::Claim };
                let claim = Ev { id: [0xff; 32], seat: 1 - me, created_at: c / 1000 + 1, sig: [0; 64], body: Vec::new(), p, received: 0, unchecked: false };
                let stands = |h: &Game| {
                    let mut h = h.clone();
                    h.metas.push(claim.clone());
                    against(end(&h))
                };
                need(!stands(&g) || stands(self))?;
            }
        }
        *self = g;
        Ok(ids)
    }

    /// This player's stored events — links and declarations — at each seq where it has a link and another event (another
    /// device's at the seq of one made here): (seq, type, id), ascending (seq, id).
    pub fn own_forks(&self) -> Vec<(u32, u8, [u8; 32])> {
        let mine: Vec<&Ev> = self.chain.iter().chain(&self.metas).filter(|e| e.seat == self.me).collect();
        let forked = |s: u32| mine.iter().filter(|x| x.seq() == s).count() > 1 && mine.iter().any(|x| x.seq() == s && is_link(x.p.ty()));
        let mut out: Vec<(u32, u8, [u8; 32])> = mine.iter().filter(|e| forked(e.seq())).map(|e| (e.seq(), e.p.ty(), e.id)).collect();
        sort_by(&mut out, |a, b| (a.0, a.2) < (b.0, b.2));
        out
    }

    /// NIP-09 deletion requests for this player's events in the game (ops.rs Delete), signed by its per-game key: the
    /// ones stored or held here, then `extra`, at most DELETE_IDS a request.
    pub fn delete(&self, identity: &[u8; 32], now: u64, extra: &[[u8; 32]]) -> Result<Vec<Vec<u8>>> {
        self.signing_clock(now)?;
        let sk = self.own_sk(identity)?;
        let mut ids: Vec<[u8; 32]> = self.chain.iter().chain(&self.metas).filter(|e| e.seat == self.me).map(|e| e.id).collect();
        ids.extend(self.held.iter().filter(|h| h.seat == self.me).map(|h| h.id));
        let mut known = ids.clone();
        sort_by(&mut known, |a, b| a < b);
        let mut extra = extra.to_vec();
        sort_by(&mut extra, |a, b| a < b);
        extra.dedup();
        ids.extend(extra.into_iter().filter(|x| known.binary_search(x).is_err()));
        let mut kind = Vec::new();
        nostr::decimal(&mut kind, event::KIND as u64);
        let mut out = Vec::new();
        for chunk in ids.chunks(DELETE_IDS) {
            let hexes: Vec<Vec<u8>> = chunk.iter().map(|x| {
                let mut s = Vec::with_capacity(64);
                nostr::hex(&mut s, x);
                s
            }).collect();
            let mut tags: Vec<Vec<&[u8]>> = hexes.iter().map(|x| vec![&b"e"[..], &x[..]]).collect();
            tags.push(vec![&b"k"[..], &kind[..]]);
            let ev = nostr::Event { pubkey: self.keys[self.me as usize], created_at: now / 1000, kind: 5, tags, content: b"" };
            let (id, sig) = nostr::sign(&sk, &ev, &[0; 32])?;
            out.push(nostr::to_json(&ev, &id, &sig));
        }
        Ok(out)
    }

    /// A note to the opponent (chat, nudges): never stored.
    pub fn note(&self, identity: &[u8; 32], now: u64, payload: &[u8]) -> Result<event::Signed> {
        let sec = self.secrets(identity)?;
        self.signing_clock(now)?;
        if payload.len() > event::MAX_PAYLOAD {
            return Err(Error::BadLength);
        }
        let body = Parsed { version: event::VERSION, seq: 0, prev: [0; 32], body: Body::Note { payload: payload.to_vec() } }.encode();
        event::seal(&sec.sk, &Spec { kind: event::KIND, created_at: now / 1000, other: &self.keys[self.other() as usize], conv: &sec.conv, reference: None, body: &body })
    }

    /// The delivery receipt for the opponent's event `id` (ops.rs Ack): the earliest receipt this player is known to
    /// have had, never a guess.
    pub fn ack(&mut self, identity: &[u8; 32], now: u64, id: &[u8; 32], payload: &[u8]) -> Result<event::Signed> {
        let sec = self.secrets(identity)?;
        if payload.len() > event::MAX_PAYLOAD {
            return Err(Error::BadLength);
        }
        self.signing_clock(now)?;
        // The earliest this player is known to have had it; Missing when that's unknown (restored from relays): an
        // ack states a receipt, never a guess.
        let received = match self.find(id) {
            Some(i) if self.chain[i].seat != self.me => self.first_receipt(&self.chain[i]),
            Some(_) => return Err(Error::Illegal),
            None if self.metas.iter().any(|m| m.id == *id && m.seat == self.me) => return Err(Error::Illegal),
            None => self.metas.iter().find(|m| m.id == *id && m.seat != self.me).map(|m| m.received).filter(|&r| r != 0),
        }
        .ok_or(Error::Missing)?
        // No receipt after the ack stating it (another device's, from a fast clock).
        .min(now);
        let body = Parsed { version: event::VERSION, seq: 0, prev: [0; 32], body: Body::Ack { reference: *id, received, payload: payload.to_vec() } }.encode();
        let other = self.keys[self.other() as usize];
        let signed = event::seal(&sec.sk, &Spec { kind: event::KIND, created_at: now / 1000, other: &other, conv: &sec.conv, reference: Some(id), body: &body })?;
        self.record_ack(*id, self.me, received);
        Ok(signed)
    }

    /// Checks every play applied without the word list (ops.rs Check), dropping the ones that fail; returns them.
    pub fn check(&mut self, identity: &[u8; 32], words: &Words) -> Result<Vec<([u8; 32], Error)>> {
        let lexicon = words.lexicon(&self.rules).ok_or(Error::Missing)?;
        let sec = self.secrets(identity)?;
        let mut g = self.clone();
        let mut refused = Vec::new();
        while let Some(i) = g.chain.iter().position(|e| e.unchecked) {
            let path = g.path_to(i)?;
            match g.replay(&sec, &path, WordMode::Recheck(&lexicon))?.1 {
                Some((j, err)) => {
                    let id = g.chain[j].id;
                    g.remove_subtree(id);
                    refused.push((id, err));
                }
                None => {
                    for &k in &path {
                        g.chain[k].unchecked = false;
                    }
                }
            }
        }
        *self = g;
        Ok(refused)
    }

    /// An opaque tag both players of this game can compute and nobody else: MAC(KDF(conversation key, "game-tag"),
    /// [label, data]) — e.g. the push timer's sequence id ("timer", seat).
    pub fn game_tag(&self, identity: &[u8; 32], label: &[u8], data: &[u8]) -> Result<[u8; 32]> {
        let sec = self.secrets(identity)?;
        Ok(mac(&kdf(&sec.conv, "game-tag", &[]), &[label, data]))
    }
}

// ---- what the host sees ------------------------------------------------------------------------------------------

impl Game {
    fn accept_of(&self, path: &[usize]) -> Option<(&[u8; 32], &[u8])> {
        path.first().and_then(|&i| match &self.chain[i].p.body {
            Body::Accept { identity, terms, .. } => Some((identity, &terms[..])),
            _ => None,
        })
    }

    pub fn view(&self, identity: &[u8; 32], now: u64) -> Result<View> {
        self.own_sk(identity)?;
        let state = match self.replayed(identity) {
            Ok(x) => Some(x),
            // An Offer state, or a taker's game whose Accept this device hasn't seen.
            Err(Error::Missing) => None,
            Err(e) => return Err(e),
        };
        let (live, terminal) = match &state {
            Some((_, l, t)) => (Some(l), *t),
            None => (None, None),
        };
        let path = live.map_or(Vec::new(), |l| l.path.clone());
        let (seq, head, head_time) = match path.last() {
            Some(&h) => (self.chain[h].seq() + 1, self.chain[h].id, self.chain[h].created_at),
            None => (1, self.offer_id, 0),
        };
        let tc = self.o.tc;
        let to_move = live.filter(|l| terminal.is_none_or(|t| t.provisional) && !l.ended).map(|l| l.mover());
        // Under a provisional claim only an in-time mover may still act (END, agree): as Declare decides.
        let can_act = terminal.is_none() || live.is_some_and(|l| l.mover() == self.me && !self.deadline(l).is_some_and(|d| (now / 1000).saturating_mul(1000) > d));
        let mut flags = 0u32;
        let mut set = |cond: bool, f: u32| {
            if cond {
                flags |= f;
            }
        };
        set(path.iter().any(|&i| self.chain[i].unchecked), flag::UNCHECKED);
        for m in &self.metas {
            let mine = m.seat == self.me;
            if let Body::Abort { reason } = m.p.body {
                let f = match (reason == 3, mine) {
                    (false, true) => flag::ABORT_MINE,
                    (false, false) => flag::ABORT_THEIRS,
                    (true, true) => flag::END_MINE,
                    (true, false) => flag::END_THEIRS,
                };
                // Under a provisional claim too while the mover is in time (it may still agree).
                set(*m.prev() == head && !path.is_empty() && terminal.is_none_or(|t| t.provisional) && (mine || can_act), f);
            }
        }
        set(terminal.is_some_and(|t| t.provisional), flag::PROVISIONAL);
        // After a resignation (a conceded timeout too) no wait past it: what arrives can't change the winner (a seat
        // adds only its own resignations). An earlier one on a twin this device lacks still moves the cut (scores,
        // transcript); sync brings that twin unless its author withholds it — a modified client's, accepted.
        // After any other final end, only for an event signed within ENDED_WAIT_MS (another device's twin still
        // draining).
        let resigned = terminal.is_some_and(|t| !t.provisional && matches!(t.end, End::Resign(_) | End::Timeout(_)));
        let ended = terminal.is_some_and(|t| !t.provisional);
        // From when this device first held it (`since`), not its signing: a device catching up late waits too.
        let waits = |h: &Held| !ended || h.since.saturating_add(ENDED_WAIT_MS) > now;
        // Below the head too when its parent's (seat, seq) slot is at the cap: the twin it waits for may be one the
        // sibling cap turned away in a partial Rebuild. (A seat can fill its own old slot within the cap: then its held
        // events there count — an open issue, see the referee report.)
        let full = |h: &Held| h.seq >= 2 && [A, B].iter().any(|&s| self.chain.iter().filter(|e| e.seat == s && e.seq() == h.seq - 1).count() >= MAX_SIBLINGS);
        // What a cap pushed out waits whatever its seq — the twin below the head may be what a partial Rebuild turned
        // away — until Apply or Rebuild is given it again; on a finished game only for a while. (A forged push past the
        // held cap therefore keeps HELD on a running game: an extra Rebuild an open, an open issue.)
        let out_waits = self.out.iter().any(|o| !ended || o.since.saturating_add(ENDED_WAIT_MS) > now);
        set(self.lost || (!resigned && (out_waits || self.held.iter().any(|h| (h.seq >= seq || full(h)) && waits(h)))), flag::HELD);
        // (Every own event of the newest second — signing times are whole seconds — and, in a finished game, those it
        // ends at: an earlier-signed resignation or agreement half a later move of another device doesn't cover.)
        let mine = || self.chain.iter().chain(&self.metas).filter(|e| e.seat == self.me);
        let had = |e: &Ev| self.acks.iter().any(|a| a.id == e.id && a.seat != self.me) || self.extends(&e.id, self.me);
        let ends_at = |e: &Ev| ended && (e.id == head || *e.prev() == head);
        // (None of its own: nothing she lacks.)
        set(mine().map(|e| e.created_at).max().is_none_or(|t| mine().filter(|e| e.created_at == t || ends_at(e)).all(had)), flag::HAD);
        let (id_b, terms_b) = self.accept_of(&path).map_or(([0; 32], Vec::new()), |(i, t)| (*i, t.to_vec()));
        let r = self.rules.rack_size() as u32;
        let mut v = View {
            version: event::VERSION,
            me: self.me,
            offer_id: self.offer_id,
            game_id: self.game_id(),
            keys: self.keys,
            identities: [self.o.identity, id_b],
            seq,
            head,
            head_time,
            starter: live.map(|l| l.starter),
            to_move,
            flags,
            bag: (self.rules.tiles().total() as u32).saturating_sub(2 * r),
            rack_counts: [r, r],
            rack: Vec::new(),
            scores: [0, 0],
            board: vec![0; self.rules.layout().area()],
            banks: [tc.bank as i64; 2],
            deadline: None,
            acked: None,
            created: self.o.created,
            handicap: self.o.handicap,
            komi: self.rules.ruleset().komi_halves,
            terminal,
            lexicon: self.rules.ruleset().lexicon.hash,
            ruleset: self.ruleset.clone(),
            first: self.o.first,
            tc,
            expires: self.o.expires,
            terms: [self.o.terms.clone(), terms_b],
            moves: Vec::new(),
            // The game's earliest Accept by (key, id): fixed once stored, whichever branch grows.
            accept: self.chain.iter().filter(|e| e.seq() == 1).map(|e| (e.created_at.max(self.o.created), e.id)).min().map(|(k, id)| (id, k)),
        };
        if let Some(l) = live {
            let (g, s) = (&l.game, l.starter);
            let by_seat = |x: [i32; 2]| if s == A { x } else { [x[1], x[0]] };
            v.bag = g.bag() as u32;
            v.rack_counts = [g.rack_len(s) as u32, g.rack_len(1 - s) as u32];
            v.rack = g.rack(self.me ^ s).to_vec();
            v.scores = by_seat(g.scores());
            v.board = g.board().to_vec();
            v.banks = l.clock.bank;
            // The clock runs, and can be claimed, only while someone is to move (a provisional timeout included).
            if let Some(m) = to_move {
                // Under a provisional claim too while in time: an in-time END beats it.
                if m == self.me && can_act && g.may_claim_end() {
                    v.flags |= flag::MAY_END;
                }
                v.deadline = self.deadline(l);
                let answered = &self.chain[l.answered()];
                v.acked = if m != self.me && answered.seat == self.me { self.ack_of(answered) } else { None };
                // Display only (`now`): this player may claim the mover's timeout.
                if self.claimable(l, now) {
                    v.flags |= flag::CLAIMABLE;
                }
            }
            // An opponent's exchange shows only its count; an own one which tiles went back; nobody's draws.
            v.moves = l.turns.iter().map(|t| TurnRec { drawn: Vec::new(), returned: if t.seat == self.me { t.returned.clone() } else { Vec::new() }, ..t.clone() }).collect();
        }
        Ok(v)
    }

    /// The whole deal once the game is over for good (ops.rs Deal): never while a claim isn't conceded — an in-time
    /// move can still resume the game (DESIGN §7).
    pub fn deal(&self, identity: &[u8; 32]) -> Result<DealRecord> {
        let (_, live, t) = self.replayed(identity)?;
        let t = t.ok_or(Error::Illegal)?;
        need(!t.provisional)?;
        // Not before Check has passed every play on it.
        if live.path.iter().any(|&i| self.chain[i].unchecked) {
            return Err(Error::Missing);
        }
        // How the game stopped, as the rules' transcript says it: a forfeit, a claimed or agreed end.
        let stop = match t.end {
            End::Resign(x) | End::Timeout(x) | End::Abort(Some(x)) if !live.ended => Some(rules::Stop::Forfeit(x ^ live.starter)),
            End::Claimed(_) => Some(rules::Stop::Claimed),
            End::AgreedEnd => Some(rules::Stop::Agreed),
            _ => None,
        };
        let transcript = rules::Transcript { stop, ..transcript(&live) };
        let times = live.turns.iter().map(|t| (t.created_at, t.received)).collect();
        let choices = live.turns.iter().map(|t| (t.choice, t.other.clone())).collect();
        Ok(DealRecord { game_id: self.game_id().unwrap_or([0; 32]), starter: live.starter, terminal: t, transcript, times, luck: live.deal.luck_key(), choices })
    }

    /// Every stored event as relay JSON (chain, metas, then held events), for byte-identical
    /// republishing by either player. The Offer isn't an event.
    pub fn events(&self, identity: &[u8; 32]) -> Result<Vec<Vec<u8>>> {
        let mut out = Vec::new();
        if self.taker {
            let conv = self.secrets(identity)?.conv;
            for e in self.chain.iter().chain(&self.metas) {
                out.push(event::json(&self.keys[e.seat as usize], &self.spec(e, &conv), &e.sig)?);
            }
        }
        for raw in self.held.iter().map(|h| &h.raw) {
            let inc = Incoming::read(raw)?;
            out.push(nostr::to_json(&inc.ev, &inc.id, &inc.sig));
        }
        Ok(out)
    }
}

/// The game so far as crates/rules' Transcript (opening racks in turn order, every turn's move, draw and returns).
fn transcript(live: &Live) -> rules::Transcript {
    let s = live.starter as usize;
    rules::Transcript {
        opening: [live.deal.opening[s].clone(), live.deal.opening[1 - s].clone()],
        turns: live.turns.iter().map(|t| rules::Turn { mv: t.mv.clone(), drawn: t.drawn.clone(), returned: t.returned.clone() }).collect(),
        stop: None,
    }
}

// ---- share-move links ---------------------------------------------------------------------------------------------

impl Game {
    /// Stored events of one author in a share-move link's form (ops.rs Share). Everything else in an event (kind, tags,
    /// expiration) follows from these and the game, so expand() rebuilds it.
    pub fn share(&self, identity: &[u8; 32], ids: &[[u8; 32]]) -> Result<Vec<u8>> {
        let conv = self.secrets(identity)?.conv;
        let evs = ids.iter().map(|id| self.chain.iter().chain(&self.metas).find(|e| e.id == *id).ok_or(Error::Missing)).collect::<Result<Vec<_>>>()?;
        let seat = evs.first().ok_or(Error::Malformed)?.seat;
        need(evs.iter().all(|e| e.seat == seat))?;
        let mut w = Writer::new();
        w.raw(&self.keys[seat as usize]).varint(evs.len() as u64);
        for e in evs {
            w.varint(e.created_at).raw(&e.sig).bytes(&b64::decode(&event::content(&conv, e.created_at, &e.body)?)?);
        }
        Ok(w.done())
    }

    /// A share-move link's form back into its events, in Apply's input form (ops.rs Expand).
    pub fn expand(&self, identity: &[u8; 32], link: &[u8]) -> Result<Vec<Vec<u8>>> {
        let mut r = Reader::new(link);
        let author = r.arr()?;
        // An Offer state meets its taker's Accept the same way.
        let seat = if author == self.keys[A as usize] {
            A
        } else if !self.taker || author == self.keys[B as usize] {
            B
        } else {
            return Err(Error::OutOfOrder);
        };
        let mut k = self.keys(identity)?;
        let opponent = if seat == self.me { self.keys[self.other() as usize] } else { author };
        let conv = self.secrets_with(&mut k, &opponent)?.conv;
        let recipient = self.keys[1 - seat as usize];
        let n = r.count(r.remaining() / 66)?;
        let evs = (0..n)
            .map(|_| {
                let (created_at, sig) = (r.varint()?, r.arr()?);
                let body = event::open(&conv, &b64::encode(r.bytes()?))?;
                let reference = match Parsed::decode(&body)?.body {
                    Body::Ack { reference, .. } => Some(reference),
                    _ => None,
                };
                event::raw(&author, &Spec { kind: event::KIND, created_at, other: &recipient, conv: &conv, reference: reference.as_ref(), body: &body }, &sig)
            })
            .collect::<Result<Vec<_>>>()?;
        r.end()?;
        Ok(evs)
    }
}

// ---- the state blob = the compact transcript ----------------------------------------------------------------------

impl Game {
    /// The state the host stores between calls and, encrypted to itself, in its self-index (DESIGN §7b). It begins with
    /// the game's protocol version, like the Offer, so the shell routes it to that version's pinned module (DESIGN §4),
    /// whose state format is fixed with it: protocol version varint ‖ me u8 ‖ lp(Offer) ‖ lp(ruleset) ‖ taker (0 | 1 ‖
    /// key[32]) ‖ count ‖ per chain event (id[32] ‖ seat u8 ‖ created_at ‖ sig[64] ‖ lp(body) ‖ received ‖ unchecked
    /// u8) ‖ count ‖ per meta (id ‖ seat ‖ created_at ‖ sig ‖ lp(body) ‖ received) ‖ count ‖ per held event (lp(event)
    /// ‖ received ‖ since ‖ seat ‖ seq ‖ prev[32]) ‖ count ‖ per ack (id[32] ‖ seat ‖ received) ‖ lost u8 ‖ count ‖ per
    /// event pushed out (id[32] ‖ seat ‖ seq ‖ since). Ids are a cache: Rebuild recomputes and verifies everything.
    pub fn encode(&self) -> Vec<u8> {
        self.encode_as(false)
    }

    /// The self-index record (DESIGN §7b): the state in minimal form — no event or ack ids (Rebuild recomputes them
    /// from created_at, signature and body), its `me` byte with bit 7 set, an ack naming its event by index (chain
    /// events, then metas), held events and acks of events not stored left out. RECORD_TURN_BOUND bounds a turn's
    /// share of it.
    /// The opening record (ops.rs Stub): the record of this game cut to its Accept, for a game too big for a record — a
    /// restore from it knows the game and fetches the rest.
    pub fn stub(&self) -> Result<Vec<u8>> {
        let mut g = self.clone();
        let keep: Vec<[u8; 32]> = self.canonical().first().map(|&i| self.chain[i].id).into_iter().collect();
        g.chain.retain(|e| keep.contains(&e.id));
        g.acks.retain(|a| keep.contains(&a.id));
        (g.metas, g.held, g.out, g.lost) = (Vec::new(), Vec::new(), Vec::new(), false);
        g.record()
    }

    pub fn record(&self) -> Result<Vec<u8>> {
        let r = self.encode_as(true);
        if r.len() > RECORD_BUDGET {
            return Err(Error::BadLength);
        }
        Ok(r)
    }

    fn encode_as(&self, minimal: bool) -> Vec<u8> {
        let mut w = Writer::new();
        w.varint(event::VERSION).u8(self.me | (minimal as u8) << 7).bytes(&self.offer).bytes(&self.ruleset);
        match self.taker {
            true => w.u8(1).raw(&self.keys[B as usize]),
            false => w.u8(0),
        };
        w.varint(self.chain.len() as u64);
        // In a record this player's own events carry neither signature nor receipt: the signature follows from the
        // identity (deterministic signing), the receipt (its first relay OK) is device-local and restarts unknown.
        let full = |e: &Ev| !minimal || e.seat != self.me;
        for e in &self.chain {
            if !minimal {
                w.raw(&e.id);
            }
            w.u8(e.seat).varint(e.created_at);
            if full(e) {
                w.raw(&e.sig);
            }
            w.bytes(&e.body);
            if full(e) {
                w.varint(e.received);
            }
            w.u8(e.unchecked as u8);
        }
        w.varint(self.metas.len() as u64);
        for m in &self.metas {
            if !minimal {
                w.raw(&m.id);
            }
            w.u8(m.seat).varint(m.created_at);
            if full(m) {
                w.raw(&m.sig);
            }
            w.bytes(&m.body);
            if full(m) {
                w.varint(m.received);
            }
        }
        // Held events stay out of a record (a restore fetches them again; their size isn't bounded per turn).
        let held: &[Held] = if minimal { &[] } else { &self.held };
        w.varint(held.len() as u64);
        for h in held {
            w.bytes(&h.raw).varint(h.received).varint(h.since).u8(h.seat).varint(h.seq as u64).raw(&h.prev);
        }
        let stored: Vec<([u8; 32], u8)> = self.chain.iter().chain(&self.metas).map(|e| (e.id, e.seat)).collect();
        let mut acks: Vec<(usize, &Ack)> = self.acks.iter().filter_map(|a| stored.iter().position(|x| x.0 == a.id && x.1 != a.seat).map(|n| (n, a))).collect();
        // In the event's order, whatever order the acks arrived in: a canonical record.
        sort_by(&mut acks, |a, b| (a.0, a.1.seat) < (b.0, b.1.seat));
        match minimal {
            false => {
                w.varint(self.acks.len() as u64);
                for a in &self.acks {
                    w.raw(&a.id).u8(a.seat).varint(a.received);
                }
            }
            true => {
                w.varint(acks.len() as u64);
                for (n, a) in acks {
                    w.varint(n as u64).u8(a.seat).varint(a.received);
                }
            }
        }
        // A record leaves `out` out but keeps its mark: whoever reads it Rebuilds with the game's events (HELD).
        w.u8((self.lost || (minimal && !self.out.is_empty())) as u8);
        if !minimal {
            w.varint(self.out.len() as u64);
            for o in &self.out {
                w.raw(&o.id).u8(o.seat).varint(o.seq as u64).varint(o.since);
            }
        }
        w.done()
    }

    /// Reads a state blob without verifying signatures (it's this device's own storage); everything parses strictly.
    pub fn decode(bytes: &[u8]) -> Result<Game> {
        Game::decode_as(bytes, None)
    }

    /// A state blob or, with the identity to recompute ids, a self-index record (Game::record).
    fn decode_as(bytes: &[u8], identity: Option<&[u8; 32]>) -> Result<Game> {
        let mut r = Reader::new(bytes);
        // Another version's state: its own module reads it.
        if r.varint()? != event::VERSION {
            return Err(Error::UnknownVersion);
        }
        let me = r.u8()?;
        let (minimal, me) = (me & 0x80 != 0, me & 0x7f);
        if minimal && identity.is_none() {
            return Err(Error::Malformed);
        }
        let id_of = |r: &mut Reader| -> Result<[u8; 32]> { if minimal { Ok([0; 32]) } else { r.arr() } };
        let (offer, ruleset_bytes) = (r.bytes()?, r.bytes()?);
        let info = parse_offer(offer, Some(ruleset_bytes))?;
        let rules = info.rules.ok_or(Error::Malformed)?;
        let mut g = Game::new(me, offer.to_vec(), info.o, info.id, ruleset_bytes.to_vec(), rules);
        match r.u8()? {
            0 => {}
            1 => {
                g.keys[B as usize] = r.arr()?;
                g.taker = true;
            }
            _ => return Err(Error::Malformed),
        }
        if me > 1 || (me == B && !g.taker) {
            return Err(Error::Malformed);
        }
        let seat = |r: &mut Reader| -> Result<u8> {
            let s = r.u8()?;
            if s > 1 { Err(Error::Malformed) } else { Ok(s) }
        };
        let n = r.count(r.remaining())?;
        for _ in 0..n {
            let (id, seat, created_at) = (id_of(&mut r)?, seat(&mut r)?, r.varint()?);
            let own = minimal && seat == me;
            let sig = if own { [0; 64] } else { r.arr()? };
            let body = r.bytes()?.to_vec();
            let received = if own { 0 } else { r.varint()? };
            let unchecked = match r.u8()? {
                0 => false,
                1 => true,
                _ => return Err(Error::Malformed),
            };
            let p = Parsed::decode(&body)?;
            if !is_link(p.ty()) || (p.seq == 1) != matches!(p.body, Body::Accept { .. }) {
                return Err(Error::Malformed);
            }
            g.chain.push(Ev { id, seat, created_at, sig, body, p, received, unchecked });
        }
        // Allocation guards only: the caps are enforced where entries are admitted.
        let n = r.count(r.remaining())?;
        for _ in 0..n {
            let (id, seat, created_at) = (id_of(&mut r)?, seat(&mut r)?, r.varint()?);
            let own = minimal && seat == me;
            let sig = if own { [0; 64] } else { r.arr()? };
            let body = r.bytes()?.to_vec();
            let received = if own { 0 } else { r.varint()? };
            let p = Parsed::decode(&body)?;
            if !matches!(p.body, Body::Resign { .. } | Body::Abort { .. } | Body::Claim) {
                return Err(Error::Malformed);
            }
            g.metas.push(Ev { id, seat, created_at, sig, body, p, received, unchecked: false });
        }
        let n = r.count(r.remaining())?;
        for _ in 0..n {
            let raw = r.bytes()?.to_vec();
            let id = raw.get(..32).and_then(|x| x.try_into().ok()).ok_or(Error::Malformed)?;
            let (received, since, seat, seq, prev) = (r.varint()?, r.varint()?, seat(&mut r)?, r.u32()?, r.arr()?);
            g.held.push(Held { raw, received, since, id, seat, seq, prev });
        }
        // A record's ids, recomputed: each event is a function of its author's key, created_at, body and signature —
        // this player's own re-signed (deterministic: the same signature).
        if let Some(identity) = identity.filter(|_| minimal) {
            if !g.chain.is_empty() || !g.metas.is_empty() {
                let sec = g.secrets(identity)?;
                let signed = g
                    .chain
                    .iter()
                    .chain(&g.metas)
                    .map(|e| match e.seat == me {
                        true => event::seal(&sec.sk, &g.spec(e, &sec.conv)).map(|s| (s.id, s.sig)),
                        false => Ok((event::raw(&g.keys[e.seat as usize], &g.spec(e, &sec.conv), &e.sig)?[..32].try_into().map_err(|_| Error::Malformed)?, e.sig)),
                    })
                    .collect::<Result<Vec<([u8; 32], [u8; 64])>>>()?;
                for (e, (id, sig)) in g.chain.iter_mut().chain(g.metas.iter_mut()).zip(signed) {
                    (e.id, e.sig) = (id, sig);
                }
            }
        }
        let n = r.count(r.remaining())?;
        for _ in 0..n {
            let id = match minimal {
                false => r.arr()?,
                true => {
                    let k = r.varint()? as usize;
                    g.chain.iter().chain(&g.metas).nth(k).ok_or(Error::Malformed)?.id
                }
            };
            g.acks.push(Ack { id, seat: seat(&mut r)?, received: r.varint()? });
        }
        g.lost = match r.u8()? {
            0 => false,
            1 => true,
            _ => return Err(Error::Malformed),
        };
        if !minimal {
            let n = r.count(r.remaining() / 34)?;
            for _ in 0..n {
                g.out.push(Out { id: r.arr()?, seat: seat(&mut r)?, seq: r.u32()?, since: r.varint()? });
            }
        }
        r.end()?;
        Ok(g)
    }

    /// Checks blobs are one game and returns them decoded, with a fresh game of theirs (and its taker, if any knows
    /// it).
    fn base(identity: &[u8; 32], blobs: &[&[u8]]) -> Result<(Vec<Game>, Game)> {
        let games = blobs.iter().map(|b| Game::decode_as(b, Some(identity))).collect::<Result<Vec<_>>>()?;
        let first = games.first().ok_or(Error::Missing)?;
        let taker = games.iter().find(|g| g.taker).map(|g| g.keys[B as usize]);
        if games.iter().any(|g| g.offer_id != first.offer_id || g.me != first.me || (g.taker && Some(g.keys[B as usize]) != taker)) {
            return Err(Error::OutOfOrder);
        }
        let mut g = Game::new(first.me, first.offer.clone(), first.o.clone(), first.offer_id, first.ruleset.clone(), (*first.rules).clone());
        if let Some(k) = taker {
            g.keys[B as usize] = k;
            g.taker = true;
        }
        g.own_sk(identity)?;
        Ok((games, g))
    }

    /// The game rebuilt from scratch out of state blobs and relay events, every event verified again (ops.rs Rebuild);
    /// returns the state and every event refused for good.
    pub fn rebuild(identity: &[u8; 32], now: u64, blobs: &[&[u8]], events: &[(&[u8], u64)], words: Option<&Words>) -> Result<(Game, Refused)> {
        let (games, mut g) = Game::base(identity, blobs)?;
        let mut k = g.keys(identity)?;
        k.quiet = true;
        k.clock = now;
        let mut raws: Vec<(Vec<u8>, u64)> = Vec::new();
        for b in &games {
            if b.taker {
                let conv = g.secrets_with(&mut k, &b.keys[b.other() as usize])?.conv;
                for e in b.chain.iter().chain(&b.metas) {
                    raws.push((event::raw(&b.keys[e.seat as usize], &b.spec(e, &conv), &e.sig)?, e.received));
                }
            }
            raws.extend(b.held.iter().map(|h| (h.raw.clone(), h.received)));
        }
        let from_blobs = raws.len();
        raws.extend(events.iter().map(|(e, t)| (e.to_vec(), *t)));
        let (incs, blob): (Vec<(Incoming, u64)>, Vec<bool>) = raws.iter().enumerate().filter_map(|(n, (e, t))| Incoming::read(e).ok().map(|i| ((i, *t), n < from_blobs))).unzip();
        // Each event once (two relays, overlapping pages): the earliest receipt of its copies, a blob's copy first.
        let mut order: Vec<usize> = (0..incs.len()).collect();
        sort_by(&mut order, |&a, &b| (incs[a].0.id, a) < (incs[b].0.id, b));
        let mut firsts: Vec<usize> = Vec::with_capacity(order.len());
        for &n in &order {
            match firsts.last() {
                Some(&f) if incs[f].0.id == incs[n].0.id => {}
                _ => firsts.push(n),
            }
        }
        sort_by(&mut firsts, |a, b| a < b);
        // Every copy's receipt, and whether it came from a blob (this player's own knowledge) or the events (fetch
        // times).
        let receipts: Vec<([u8; 32], u64, bool)> = incs.iter().zip(&blob).map(|((i, t), &b)| (i.id, *t, b)).collect();
        let blob: Vec<bool> = firsts.iter().map(|&n| blob[n]).collect();
        let incs: Vec<(Incoming, u64)> = {
            let mut all: Vec<Option<(Incoming, u64)>> = incs.into_iter().map(Some).collect();
            firsts.iter().filter_map(|&n| all[n].take()).collect()
        };
        // Parents first: Accepts, then chain links by seq, then metas and notes; what can't be read here goes last.
        let mut keyed = Vec::with_capacity(incs.len());
        // From an Offer state, the taker this Rebuild starts: the first Accept in View's `accept` order
        // (max(created_at, the Offer's created), then id) — its key opens the inviter's own events too, so they key,
        // pin and gap-scan in parent order like the taker's.
        let taker = if g.me == A && !g.taker {
            incs.iter()
                .filter(|(i, _)| i.ev.pubkey != g.keys[A as usize])
                .filter(|(i, _)| g.secrets_with(&mut k, &i.ev.pubkey).and_then(|s| i.body(&s.conv)).and_then(|b| Parsed::decode(&b)).is_ok_and(|p| matches!(p.body, Body::Accept { .. })))
                .map(|(i, _)| (i.ev.created_at.max(g.o.created), i.id, i.ev.pubkey))
                .min()
                .map(|x| x.2)
        } else {
            None
        };
        // Each event's parent (links and metas), for the gap test below.
        let mut keyed_prev: Vec<Option<([u8; 32], u32)>> = Vec::with_capacity(incs.len());
        let (mut early, mut taker_early): (Vec<[u8; 32]>, Vec<[u8; 32]>) = (Vec::new(), Vec::new());
        for (n, (inc, _)) in incs.iter().enumerate() {
            // The other seat's key: the inviter's on a taker's device; on the inviter's, the taker's (a candidate's own
            // key while the Offer state has none).
            let opponent = if g.me == B {
                g.keys[A as usize]
            } else if inc.ev.pubkey == g.keys[A as usize] {
                taker.unwrap_or(g.keys[B as usize])
            } else {
                inc.ev.pubkey
            };
            let parsed = g.secrets_with(&mut k, &opponent).and_then(|s| inc.body(&s.conv)).and_then(|b| Parsed::decode(&b));
            keyed_prev.push(parsed.as_ref().ok().filter(|p| !matches!(p.body, Body::Note { .. } | Body::Ack { .. } | Body::Accept { .. })).map(|p| (p.prev, p.seq)));
            // The links a decision names, pinned before their twins arrive (admit): a resignation's, an early abort's
            // (at a taker's link of seq ≤ 2: before_inviters_first, checked once every link is seen).
            if let Ok(p) = &parsed {
                let seat = if inc.ev.pubkey == g.keys[A as usize] { A } else { B };
                match p.body {
                    Body::Resign { .. } => k.pins.push(p.prev),
                    Body::Abort { .. } => early.push(p.prev),
                    _ if is_link(p.ty()) && seat == B && p.seq <= 2 => taker_early.push(inc.id),
                    _ => {}
                }
            }
            let key = match parsed.map(|p| (p.ty(), p.seq)) {
                Ok((ty::ACCEPT, s)) => (0, s),
                Ok((t, s)) if is_link(t) => (1, s),
                Ok((_, s)) => (2, s),
                Err(_) => (3, 0),
            };
            // Accepts in View's `accept` order: max(created_at, the Offer's created), then id.
            let t = if key.0 == 0 { inc.ev.created_at.max(g.o.created) } else { inc.ev.created_at };
            keyed.push((key, t, inc.id, n));
        }
        k.pins.extend(early.into_iter().filter(|x| taker_early.contains(x)));
        sort_by(&mut keyed, |a, b| a < b);
        let mut refused = Vec::new();
        // Events to try again: links turned away or evicted, and anything whose parent was missing or that was held (a
        // held event can be pushed out of the held cap; Rebuild has every event, so none may need fetching again).
        let mut retry = Vec::new();
        for &(_, _, _, n) in &keyed {
            let (inc, t) = &incs[n];
            k.stored = blob[n];
            match g.apply_in(&mut k, *t, inc, words) {
                Ok(mut r) => {
                    if is_link(r.ty) || r.held {
                        retry.push(n);
                    }
                    if is_link(r.ty) && r.new && !r.held {
                        g.settle(&mut k, words, &mut r);
                        refused.extend(r.refused);
                    }
                }
                Err(Error::Missing) => retry.push(n),
                // Dated past the clock (`now`) + 10 min it waits (Clock), as Apply makes it wait; further than
                // MAX_AHEAD_MS it's Malformed and dropped.
                Err(Error::Clock) => retry.push(n),
                Err(e @ (Error::Illegal | Error::RulesReject)) => {
                    refused.push((inc.id, e));
                }
                // Another taker's game, bytes that aren't this game's.
                Err(_) => {}
            }
        }
        let mut deferred = false;
        // Until nothing more fits: a sibling turned away before the event extending it arrived gets its place back, an
        // event whose parent came later is applied — until a pass leaves the stored set as it was (a pass can store one
        // sibling and evict another), at most one pass per event.
        let stored = |g: &Game| {
            let mut ids: Vec<[u8; 32]> = g.chain.iter().chain(&g.metas).map(|e| e.id).collect();
            sort_by(&mut ids, |a, b| a < b);
            ids
        };
        for _ in 0..=retry.len() {
            let before = stored(&g);
            deferred = false;
            k.capped = false;
            for &n in &retry {
                let id = incs[n].0.id;
                if g.find(&id).is_some() || g.metas.iter().any(|m| m.id == id) {
                    continue;
                }
                k.stored = blob[n];
                match g.apply_in(&mut k, incs[n].1, &incs[n].0, words) {
                    Ok(mut r) if r.new && !r.held => {
                        g.settle(&mut k, words, &mut r);
                        refused.extend(r.refused);
                    }
                    Err(Error::Clock) => deferred = true,
                    _ => {}
                }
            }
            if stored(&g) == before {
                break;
            }
        }
        // The end as View shows it (a standing claim isn't one): past a resignation nothing waits; on a game finished
        // otherwise, only ENDED_WAIT_MS from when this device first held it.
        let t = g.replayed(identity).ok().and_then(|(_, _, t)| t).filter(|t| !t.provisional);
        let resigned = t.is_some_and(|t| matches!(t.end, End::Resign(_) | End::Timeout(_)));
        // A held event whose parent was given and neither stored nor held (refused, a twin the cap turned away,
        // deferred) waits for nothing a fetch can bring: drop it, so HELD clears (a deferral keeps `lost`; a later
        // change to what's stored raises it, and the next Rebuild brings them again from the events).
        let mut pushed = false;
        if !events.is_empty() {
            let mut given: Vec<[u8; 32]> = incs.iter().map(|(i, _)| i.id).collect();
            sort_by(&mut given, |a, b| a < b);
            // Not one whose parent is itself held: that one is still pending (its own parent missing), and so are its
            // children.
            let pending: Vec<[u8; 32]> = g.held.iter().map(|h| h.id).collect();
            g.held.retain(|h| given.binary_search(&h.prev).is_err() || pending.contains(&h.prev));
            // An event that waited for a parent not given and was pushed out of the held cap: the host has it and won't
            // give it again unless HELD says so. Gone and still waiting: neither stored, held nor refused, and its
            // parent isn't stored and wasn't given, is held, or is itself waiting.
            let mut refused_ids: Vec<[u8; 32]> = refused.iter().map(|x| x.0).collect();
            sort_by(&mut refused_ids, |a, b| a < b);
            let gone = |id: &[u8; 32]| g.find(id).is_none() && !g.metas.iter().any(|m| m.id == *id) && !g.held.iter().any(|h| h.id == *id) && refused_ids.binary_search(id).is_err();
            // Only at or past the head counts (as View counts held events): a forged event naming nothing below it
            // waits for nothing the game needs.
            // The head HELD counts from, as View's: the branch shown (cut at a final decision), not the canonical one.
            let head = if resigned { u32::MAX } else { g.branch().ok().and_then(|(p, _)| p.last().map(|&h| g.chain[h].seq())).unwrap_or(0) };
            // A finished game waits only while a held event past the head was first held (`since`) within
            // ENDED_WAIT_MS. A pushed-out event's first sight isn't kept: the held ones past the head (their `since`
            // kept) stand for it.
            let held_fresh = g.held.iter().any(|h| h.seq > head && h.since.saturating_add(ENDED_WAIT_MS) > now);
            let fresh = t.is_none() || held_fresh;
            let mut waiting: Vec<[u8; 32]> = Vec::new();
            for &(_, _, _, n) in &keyed {
                let id = incs[n].0.id;
                let Some((p, seq)) = keyed_prev.get(n).copied().flatten() else { continue };
                if g.find(&p).is_some() || !gone(&id) {
                    continue;
                }
                if given.binary_search(&p).is_err() || g.held.iter().any(|h| h.id == p) || waiting.binary_search(&p).is_ok() {
                    if let Err(k) = waiting.binary_search(&id) {
                        waiting.insert(k, id);
                    }
                    pushed |= seq > head && fresh;
                }
            }
        }
        // A held event re-held from a blob keeps when this device first held it.
        for h in g.held.iter_mut() {
            for b in &games {
                for bh in b.held.iter().filter(|bh| bh.id == h.id) {
                    h.since = h.since.min(bh.since);
                }
            }
        }
        // What the caps pushed out on the blobs' devices and this Rebuild wasn't given still waits, while View would
        // wait for it (so a finished game's record loses the mark).
        {
            let mut given_all: Vec<[u8; 32]> = incs.iter().map(|(i, _)| i.id).collect();
            sort_by(&mut given_all, |a, b| a < b);
            let waits = |o: &Out| !resigned && (t.is_none() || o.since.saturating_add(ENDED_WAIT_MS) > now);
            g.out.clear();
            for b in &games {
                for o in b.out.iter().filter(|o| given_all.binary_search(&o.id).is_err() && waits(o)) {
                    g.push_out(*o);
                }
            }
        }
        // Every meta is in: trim each seat's kinds once, with the whole set known.
        for s in [A, B] {
            for kind in [ty::ABORT, ty::CLAIM] {
                g.trim(s, kind, now);
            }
        }
        // Every event given was tried: what was pushed out and still waits keeps the mark (`pushed`), as does a
        // deferral or a play the cap turned away without the word list (`capped`: which twins count would differ from a
        // Rebuild with it); the union of states alone keeps it — but one dated ahead within MAX_AHEAD_MS waits for a
        // later Rebuild (HELD).
        g.lost = deferred || pushed || k.capped || if events.is_empty() { games.iter().any(|b| b.lost) } else { false };
        g.merge_receipts(receipts.into_iter());
        // A blob's word check stands (this player's own storage, which decode() trusts too): a host without the list
        // doesn't unmark plays it checked.
        for e in g.chain.iter_mut().filter(|e| e.unchecked) {
            e.unchecked = !games.iter().any(|b| b.chain.iter().any(|x| x.id == e.id && !x.unchecked));
        }
        // The blobs' ack receipts, once the events they belong to are back.
        for b in &games {
            for a in &b.acks {
                g.record_ack(a.id, a.seat, a.received);
            }
        }
        Ok((g, refused))
    }

    /// The earliest known receipt of each event: the earliest non-zero one of a blob's copies (this player's own
    /// knowledge) and the events'; but an opponent's 0 takes no fetch time (a restore's unknown stays unknown: a fetch
    /// would be a guess), while an own event's 0 does (a stand-in for a missed relay OK).
    fn merge_receipts(&mut self, receipts: impl Iterator<Item = ([u8; 32], u64, bool)>) {
        for (id, t, from_blob) in receipts {
            if t == 0 {
                continue;
            }
            // An opponent's 0 (a restore: unknown) stays unknown — a later fetch would be a guess (DESIGN §7: t_prev +
            // G); an own event's 0 takes the fetch (a stand-in for a missed relay OK).
            let me = self.me;
            for e in self.chain.iter_mut().chain(self.metas.iter_mut()).filter(|e| e.id == id) {
                e.received = if e.received == 0 { if e.seat == me || from_blob { t } else { 0 } } else { e.received.min(t) };
            }
            for h in self.held.iter_mut().filter(|h| h.id == id && (h.received != 0 || from_blob)) {
                h.received = if h.received == 0 { t } else { h.received.min(t) };
            }
        }
    }
}
