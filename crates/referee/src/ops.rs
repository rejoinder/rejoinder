//! The op table of the wasm ABI (see [`crate::abi`]): every op takes one input buffer and returns one output buffer
//! whose first byte is a status — 0 for success, else an [`Error`] code — followed, on success, by the op's output.
//! Notation: `x[n]` n raw bytes; `varint` LEB128 (minimal); `lp(x)` varint length ‖ bytes; `rest` everything to the
//! end; `now` the host's corrected clock in ms since the Unix epoch (varint; events get `created_at` = now / 1000);
//! `zz` a zigzag varint; `opt(x)` 0 | 1 ‖ x; `json` a signed Nostr event as relay JSON (UTF-8), ready to publish.
//!
//! The stable contract across protocol versions (DESIGN §4): each version's module stays pinned by content hash and the
//! shell runs every game on its own version's module, so one shell talks to all of them. Once a version ships, an op's
//! number and byte layout never change: a new or changed op takes a new number (an older module answers it with status
//! 10, UnknownOp — the shell's feature test), and an output that ends in a length-delimited field only grows at the
//! end: a host ignores trailing bytes it doesn't know, and reads a field appended later only when it's there (older
//! modules' outputs are shorter); an output that is a whole `rest` (a state, a json, a record…) changes only with a new
//! op. Info (op 2) names a module's version. Routing needs no module: an Offer and a state blob both begin with their
//! protocol version as a LEB128 varint (a manifest maps it to the module's hash); events route by game (see Routing).
//! The identity-level ops (PublicKey, ConversationKey, NIP-44, NostrSign/Verify, FriendKeys, SelfTag, SelfKey,
//! StoreKey, IdentityFromPhrase, LinkId, LinkKeys) are frozen across versions and always called on the current module.
//! v1 freezes at the closed beta: until then layouts may still change (dogfood games are breakable).
//!
//! Nostr fields (`fields`): created_at varint ‖ kind varint ‖ tag count varint ‖ per tag (string count varint ‖
//! lp(UTF-8)…) ‖ lp(content). An incoming event (`event`) = id[32] ‖ sig[64] ‖ pubkey[32] ‖ fields. Move: crates/rules
//! `Move::encode` (0 pass | 1 ‖ count exchange | 2 across or 3 down ‖ row ‖ col ‖ lp(board codes, 0 where the square
//! already holds a tile)). Rack codes: 0 blank, 1.. the tile set's letters; board codes add 0x80 for a designated
//! blank. Seats: 0 = A (inviter), 1 = B (taker); 2 = none. Time control (`tc`): limit ‖ bank (ms varints; 0 ‖ 0
//! untimed; else correspondence with a per-move limit — crate::clock: v1 has no live clock or overtime). Terminal
//! (`terminal`): end code u8 (0 rules, 1 resigned, 2 timeout: claimed — provisional (the PROVISIONAL view flag) until
//! conceded —, or conceded, 3 abort, 4 surplus: the inviter turned the Accept away beyond its max takers ("this game
//! was already taken"), 5 switched: it kept another of the taker's Accepts — 4 and 5 are no result, counted by no
//! head-to-head; scores standing, decided like a rules end: 6 the seat claimed the end after the scoreless turns, 7
//! both agreed to end now, 8 the rules' turn cap) ‖ seat u8 (whom it concerns; 2 none — a one-sided abort is a decline
//! or withdrawal, a loss for that seat) ‖ winner u8 ‖ final score A zz ‖ final score B zz ‖ margin zz (A's,
//! half-points, with komi and the handicap: the winner's sign at a rules end and 6–8). Signing ops (Offer, Accept,
//! Move, Declare, Note, Ack, Delete) refuse now < 1 s with status 14 (no clock). Own forks (`forks`): count varint ‖
//! (seq varint ‖ type u8 ‖ id[32])…: this player's stored events — links and declarations — at each seq where it has a
//! link and another event (as another device's at the seq of one made here), ascending (seq, id).
//!
//! Routing (the host): an opponent's event goes to the game whose opponent key is its author; an own event (another
//! device's) to the game whose opponent key its `p` tag names; an event p-tagged to an Offer's inviter key by an
//! unknown author is a candidate Accept for that Offer state. Apply status 7 = not this game's (or a Turn after the
//! rules ended its branch).
use crate::clock::TimeControl;
use crate::codec::{Reader, Writer, unzz, zz};
use crate::game::{self, Game, Report, TurnRec, Words};
use crate::{Error, Result, keys, nip44, nostr, secp};
use alloc::vec::Vec;
use rules::Move;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Op {
    /// sk[32] → x-only pk[32]
    PublicKey = 1,
    /// (nothing) → version varint (the protocol version this module creates and plays games of) ‖ kind varint (its
    /// game events' Nostr kind).
    Info = 2,
    /// sk[32] ‖ peer pk[32] → NIP-44 v2 conversation key[32]
    ConversationKey = 3,
    /// key[32] ‖ nonce[32] (host randomness) ‖ plaintext (UTF-8, rest) → payload (base64 ASCII)
    Nip44Encrypt = 4,
    /// key[32] ‖ payload (rest) → plaintext
    Nip44Decrypt = 5,
    /// sk[32] ‖ aux[32] (host randomness) ‖ fields → json
    NostrSign = 6,
    /// event → (nothing); status 3 when the id or signature is wrong, 2 when the pubkey isn't a key
    NostrVerify = 7,
    /// identity[32] ‖ friend identity pk[32] → conv[32] ‖ sk[32] ‖ pk[32] (crate::keys::friend): friend traffic (new
    /// games, rematches, presence) is NIP-44 under `conv`, signed by this player's own sending key `sk`, whose `pk` it
    /// announces once inside the encrypted event that sets up the friendship (the friend's arrives the same way) —
    /// never under identity keys.
    FriendKeys = 9,
    /// identity[32] ‖ lp(label) ‖ data (rest) → opaque tag[32], the same on every device: self-index d tags ("game",
    /// game id), the push topic ("topic", counter), the link topic ("link", counter)
    SelfTag = 10,
    /// identity[32] → NIP-44 conversation key[32] for records encrypted to oneself (the self-index, the backup)
    SelfKey = 11,
    /// identity[32] → sk[32] ‖ pk[32]: the key that signs self-index records.
    StoreKey = 12,
    /// seed[11] → identity sk[32] ‖ pk[32] (crate::keys::identity_from_seed). The seed is the recovery phrase's
    /// canonical form and the passkey's user.id: version 1 (crate::keys::SEED_VERSION) ‖ the six 13-bit word indices
    /// big-endian in 78 bits ‖ 2 zero bits. Status 5 for another seed version, 1 for any other malformation.
    IdentityFromPhrase = 14,
    /// Offer (rest) → k[16]: a short invite link's key (DESIGN §5, `origin/#j=<k>`), the first 16 bytes of
    /// H("link", Offer) — unguessable from the Offer's random nonce. A candidate record's Offer is the link's when its
    /// k matches (a forwarded link can't be hijacked).
    LinkId = 15,
    /// k[16] → tag[32] ‖ key[32]: where and how a short link's record is kept (DESIGN §5): the record's content is
    /// Nip44Encrypt under `key` = KDF(k, "offer") of base64 (RFC 4648, padded) of lp(Offer) ‖ ruleset (empty when the
    /// build ships the Offer's), signed by a throwaway key, expiring with the Offer, stored under `tag` =
    /// H("offer-tag", k) (hex, as a single-letter tag on relays or the key at the Worker). Neither is found without
    /// the link; a candidate is the link's when LinkId of its Offer is k (ReadOffer then checks the ruleset by hash).
    LinkKeys = 16,
    /// lp(ruleset) ‖ lp(board, the view's) ‖ count varint ‖ (row u8 ‖ col u8 ‖ board code u8)… → rule u8 (0, or the
    /// crates/rules Error code refusing the placement, and nothing after it: 5 a tile code outside the tile set or a
    /// blank undesignated, 6 off the board, not in one line, a gap, an occupied square or a lone first tile, 7 not
    /// touching the board's tiles or a first play off the start square) ‖ lp(move) ‖ score (the bonus included) ‖ bonus
    /// (the part of it from playing every tile) ‖ count ‖ (down u8 ‖ row ‖ col ‖ lp(board codes) ‖ lp(tile labels) ‖
    /// score ‖ valid u8)…: the live preview of tiles being placed (crates/rules `preview`), main word first, with the
    /// resident word list (status 11 without the game's).
    Preview = 13,
    /// identity[32] ‖ now ‖ nonce[32] (host randomness) ‖ first u8 (0 coin, 1 inviter, 2 taker) ‖ handicap zz
    /// (half-points to the taker at the end, negative to the inviter; |h| ≤ 2000) ‖ tc ‖ expires varint (unix s; after
    /// now, within 7 days) ‖ lp(terms: the app's — its first byte the terms format's version (DESIGN §4: frozen at the
    /// beta), then name, relay-list hash, topics, endpoint, the accounting module's and leave table's hashes… ≤
    /// crate::event::MAX_TERMS; signed, never read here) ‖ ruleset (rest, crates/rules encoding) → lp(state) ‖
    /// lp(Offer): the Offer travels in the link or QR (with the ruleset unless the taker's app ships it: the Offer
    /// names it by `Ruleset::hash`), inside friend traffic, or encrypted in a short link's record (LinkKeys), never as
    /// a game event. Status 6 when the terms outgrow their cap; 1 for a ruleset over crate::game::MAX_RULESET bytes,
    /// with a board over crate::game::MAX_BOARD squares a side, or one this module can't read; 8 for `expires` outside
    /// (now, now + 7 days]. The Offer state takes any number of Accepts, each its own game (Apply).
    Offer = 20,
    /// now ‖ lp(Offer) ‖ ruleset (rest; empty if the host doesn't have it) → version varint ‖ Offer id[32] ‖ inviter
    /// key[32] ‖ identity A[32] ‖ ruleset id[32] ‖ first u8 ‖ tc ‖ expires ‖ lp(terms) ‖ expired u8 ‖ ruleset given u8
    /// ‖ created (unix s) ‖ handicap zz: what a taker sees before accepting. Status 5: another protocol
    /// version's Offer (its module reads it); 1 for a ruleset other than the one the Offer names or one this module
    /// can't read (a later rules encoding: update); 8 for a bad attestation, an inviter key that isn't a key or an
    /// `expires` outside (created, created + 7 days].
    ReadOffer = 21,
    /// identity[32] ‖ now ‖ lp(terms) ‖ lp(Offer) ‖ ruleset (rest) → lp(state) ‖ lp(json). The taker knows its rack at
    /// once (View) but shows it only once relays took the Accept (DESIGN §6). Sign it only when about to publish: if no
    /// relay takes it, discard it and Accept again later (its signing time starts the taker's clock when it opens).
    /// Status 8 for an expired Offer or one's own; 14 when `now` is over an hour before the Offer's `created`.
    Accept = 22,
    /// identity[32] ‖ now (the host's corrected clock, ms: an event dated more than 10 min past it waits — 14 — and
    /// more than a day past it is ignored — 1; never 0) ‖ received (when this player first had the event: this device's
    /// receipt, normally `now`; 0 when it can't know — a restore; for an own event fetched from a relay its fetch time,
    /// which stands in for a missed relay OK; 0 for an own event from anywhere else — the outbox, a link) ‖ lp(state) ‖
    /// ack opt(lp(payload): to ack a newly stored opponent event in the same call) ‖ event (rest) → lp(state) ‖ flags
    /// u8 (store the returned state whatever the flags — a duplicate own event can still date its relay OK; bit 0 new;
    /// 1 unused; 2 a play applied with its words unchecked: run Check once the word list is loaded; 3 held until an
    /// event it builds on arrives: fetch the gap; 4 the state is a new game — an Accept applied to an Offer state:
    /// store it under its game id and keep the Offer state for other takers (if that game is stored already, apply the
    /// Accept to it instead). Notes and acks always read new: dedupe them by event id) ‖ type u8 (crate::event::ty; 0
    /// unknown) ‖ seat u8 ‖ seq varint ‖ id[32] ‖ count varint ‖ id[32]… (own events that left the canonical chain:
    /// show it, drop them from the outbox — one never sent only once Discard takes it: 8, send it after all) ‖ lp(app:
    /// an Accept's terms, a note's or an ack's payload) ‖ opt(acked id[32] ‖ stated receipt ms) ‖ lp(a Turn's main
    /// word, tile labels, checked or not: the notification's, guarded by the app's blocklist — DESIGN §5) ‖ score (a
    /// Turn's) ‖ count ‖ (id[32] ‖ seat u8 ‖ type u8 ‖ seq varint)… (held events this call could apply too: ack and
    /// notify the opponent's) ‖ count ‖ lp(ack json)… (with an ack payload: for this event and the opponent's settled
    /// ones) ‖ count varint ‖ (status u8 ‖ id[32])… (held events this call refused once their parent arrived — re-sync
    /// and show them refused, as for 8/9) ‖ forks (an own move made offline that nobody has, at the seq of another
    /// device's link or final declaration: withhold it and Discard it, DESIGN §7b). The held bit is the per-event
    /// "fetch the gap" signal (the HELD view flag says some event still waits or was pushed out). Status 8 or 9: a
    /// validly signed event that breaks the protocol or the rules — re-sync (Rebuild); if it's still refused, show it
    /// "refused — Report a problem" (only a bug or a modified client gets here: both sides run one module on one word
    /// list); 11: an event it builds on is missing (fetch, retry — Apply a fetched batch in ascending created_at order
    /// and retry what answered 11 until nothing more applies), or a play forking past the per-seq cap seen without the
    /// word list (retry with the list loaded, after Check); 7: see Routing; 14: dated over 10 min past this device's
    /// clock (retry later) — more than a day past it, 1 (a modified client's: ignore it).
    Apply = 23,
    /// identity[32] ‖ now ‖ dry u8 ‖ lp(state) ‖ lp(move) ‖ lp(returned rack codes: an exchange's) ‖ choice u8 (even
    /// luck's block, DESIGN §6b: Steer gives the drawer's engine what to choose by; 0 under the uniform draw rule, when
    /// nothing is drawn or when Steer's second block is empty — else status 8) → score varint ‖
    /// lp(state) ‖ lp(json) (both empty when `dry`: only the checks). Status 9 for an illegal play or a non-word (the
    /// submit gate), 11 while the word list isn't loaded or an opponent play awaits Check, 8 when it isn't this
    /// player's turn, the game is over, or a claim stands against this player and the move would be late; 14 when this
    /// device's clock is over an hour behind the head's signing time. A move after the deadline continues the game
    /// while unclaimed. The Turn states this player's earliest known receipt of the event it answers (uncapped,
    /// DESIGN §7; none after a restore: charged from t_prev + G).
    Move = 24,
    /// identity[32] ‖ now ‖ what u8 (0 resign; 1 propose an abort — alone it ends the game before the inviter's first
    /// Turn: declining an Accept or withdrawing, a loss for this seat (a taker waiting on an inviter who never moved
    /// claims instead; an inviter whose Accept came late plays its first move — unclaimed, it continues); 2 claim the
    /// mover's timeout — the waiting player's, while the view says CLAIMABLE; giving time is not claiming yet; 3
    /// concede — only while a claim stands against this player and its own deadline has passed too: before that, move
    /// (an in-time outbox move beats the claim); 4 surplus and 5 switched — the inviter's, before its first Turn: turn
    /// this Accept away with no result, offered only while another Accept of the Offer exists (beyond the max takers in
    /// the terms, or keeping another Accept of this taker's); 6 propose ending now with scores standing (DESIGN §2:
    /// both seats' at one position end it so; never a decline); 7 end the game in place of a move, scores standing,
    /// once the previous turns were scoreless (the MAY_END view flag; a chain link like a move)) ‖ state (rest) →
    /// lp(state) ‖ lp(json). Status 8 when the game is over or the declaration doesn't fit: an abort from the claimant
    /// while its claim stands, or from the mover out of time under one (a claim before the mover's own deadline doesn't
    /// bar it); 4 or 5 from the taker or after the inviter's first Turn; 6 before it. 11 for 7 while a play on the
    /// branch awaits Check. Before signing anything but a claim (2) the host fetches the game's events and Applies
    /// them: a resignation, a decline, a void or the second half of an agreement is final at its position (an abort
    /// until its seat played on and was answered), so one signed on a stale device overturns what was played after it
    /// (DESIGN §6); an END forks like a move (the branch the opponent extends wins).
    Declare = 25,
    /// identity[32] ‖ now ‖ state (rest) → the player's own view (crate::game::View; a game decided by a resignation or
    /// an abort shows the branch to it): version varint ‖ me u8 ‖ Offer id[32] ‖ game id[32] (zeros for an Offer state)
    /// ‖ key A[32] ‖ key B[32] (per-game keys; zeros until known) ‖ identity A[32] ‖ identity B[32] ‖ seq varint (the
    /// next chain seq) ‖ head id[32] (the Offer id before an Accept) ‖ head created_at (0 before an Accept) ‖ starter
    /// u8 ‖ to move u8 ‖ flags varint (crate::game::flag) ‖ bag ‖ rack count A ‖ rack count B ‖ lp(own rack) ‖ score A
    /// zz ‖ score B zz ‖ lp(board) ‖ bank A zz ‖ bank B zz (ms) ‖ deadline (ms, the mover's as this device sees it
    /// while someone is to move; 0 none — on the waiting side from the mover's ack, else this player's first relay OK
    /// of its move (Published, or when a device of it fetched it); with neither, 0 — no relay is known to hold the
    /// move, so no claim: when this player may claim, DESIGN §7; never before the earliest a claim must pass, so on the
    /// waiting side CLAIMABLE is exactly the whole second past it) ‖ opt(terminal: also while a claim is only
    /// provisional — the PROVISIONAL flag, the mover still to move) ‖ lexicon hash[32] (LoadWordList's) ‖ lp(ruleset) ‖
    /// first u8 ‖ tc ‖ expires ‖ lp(terms A) ‖ lp(terms B) ‖ move count ‖ (seat u8 ‖ lp(move) ‖ lp(returned: own
    /// exchanges only) ‖ lp(main word, tile labels) ‖ score ‖ created_at ‖ received_at ‖ id[32])… ‖ acked opt(ms: the
    /// earliest receipt the opponent's acks stated for this player's last move while the opponent is to move — "Ana
    /// hasn't received your move yet" until it's there) ‖ created (unix s: the Offer's signing time; query Accepts
    /// `since` it − 1 h) ‖ handicap zz ‖ komi zz (the ruleset's, half-points to the second player) ‖ accept opt(id[32]
    /// ‖ key varint: the Accept's ordering key, max(its created_at, the Offer's created), s — an inviter's devices keep
    /// one Offer's Accepts in (key, id) order, the earliest first, DESIGN §6). Flags: 1 an opponent play awaits Check;
    /// 2 unused; 4 CLAIMABLE (waiting, the mover past its deadline as this device sees it); 8 / 16 an abort this player
    /// / the opponent proposed at the head; 32 PROVISIONAL (the terminal is a claimed timeout not yet conceded); 64
    /// HELD (an event past the head waits for one it builds on — below the head too when its parent's slot is full, a
    /// flood —, or one a cap pushed out hasn't been given again: once per open, fetch the game's events by both authors
    /// and Rebuild from the state plus them — an event a cap pushed out, held or a sibling in a flood, or one Rebuild
    /// deferred as dated ahead of the clock (`now`), comes back only that way; that Rebuild clears it (one without the
    /// word list doesn't while a flood's play past the per-seq cap waits for the list) unless an event past the head
    /// still waits for one no relay has — it then stays until that event arrives, the game passes it, a resignation
    /// ends the game, or on a game finished otherwise 3 days pass from when this device first held that event); 128 /
    /// 256 an "end now, scores stand" this player / the opponent proposed at the head; 512 MAY_END (this player, to
    /// move, may end the game in place of a move: Declare 7); 1024 HAD (the opponent is known to have this player's
    /// newest events — each it signed in its latest second and, once the game is over, those at its end: her ack of it,
    /// or an event of hers built on it; set too when it has none — once the game is over, Forget me may Delete; a
    /// restore knows it from a record written after her ack, or from a Rebuild with her acks while relays keep them (60
    /// days): write a finished game's record again once HAD sets).
    View = 26,
    /// identity[32] ‖ now ‖ lp(state) ‖ payload (rest, ≤ crate::event::MAX_PAYLOAD: chat, nudges) → json. Never
    /// stored.
    Note = 27,
    /// identity[32] ‖ state (rest) → count varint ‖ lp(json)…: every stored event, for byte-identical republishing.
    Events = 29,
    /// A lexicon's bytes (rest) in the form a ruleset names (rules::LexiconForm: the word graph — a DAWG, what lexicons
    /// ship as — or a canonical word list) → their SHA-256[32]. The wasm module keeps them resident (once per
    /// instance): Apply, Move, Rebuild, Check and Preview check words against them when that hash is the game's lexicon
    /// hash. Native callers pass them to [`call`]. Status 8 for a second load on one instance (a Referee per lexicon).
    LoadWordList = 30,
    /// identity[32] ‖ now (the host's corrected clock, ms, for the events' future-date check, as Apply's) ‖ count
    /// varint (≥ 1) ‖ lp(state blob)… ‖ count varint ‖ (lp(event) ‖ receipt time varint: when this player first had it
    /// — for its own events when this device fetched them from a relay, a restore included, and 0 for one not fetched
    /// from a relay (the outbox); 0 for an opponent event when this device can't know, a restore from relays)… →
    /// lp(state) ‖ count varint ‖ (status u8 ‖ id[32])… (every event refused for good — pass them again in later
    /// Rebuilds: an event built on a refused one is dropped only when the refused one is given) ‖ forks (as Apply's):
    /// the state rebuilt from scratch, every event verified again — restore, the re-sync before showing an event
    /// refused, and the union of this player's own states (this device's and its self-index record, with no events)
    /// before writing the record back. From an inviter's Offer state one taker's game is rebuilt — the Accept first in
    /// View's `accept` order (max(created_at, the Offer's created), then id) — and other takers' events are dropped:
    /// route events by author and Rebuild once per taker. An event dated more than 10 min past the clock (`now`) waits
    /// (HELD), as Apply's 14 makes it wait — up to a day ahead; further, it's dropped. With events and the word list it
    /// clears HELD: give it every event of the game (both authors), not a catch-up batch.
    Rebuild = 31,
    /// identity[32] ‖ state (rest), with the word list loaded → lp(state) ‖ count varint ‖ (status u8 ‖ id[32])… (as
    /// Apply's and Rebuild's lists): plays applied without the list are checked and the ones that fail dropped — an
    /// opponent's shown "refused — Report a problem", an own one (another device's) moved again. Then re-Apply events
    /// Apply refused with 11 meanwhile.
    Check = 32,
    /// identity[32] ‖ state (rest) → the whole deal, once the game is over for good — never while a claim stands
    /// unconceded: an in-time move can still resume the game (DESIGN §7; status 8 before: view invariant; 11 while a
    /// play awaits Check): game id[32] ‖ starter u8 ‖ terminal ‖ lp(crates/rules Transcript: opening racks in turn
    /// order, every turn's move, draw and returned tiles, stop) ‖ count ‖ (created_at ‖ received_at)… per turn ‖
    /// luck key[32] (engine `luck_seed_of`: one per game, from the deck secret under its own label — DESIGN §6b) ‖
    /// count ‖ (choice u8 ‖ lp(the block not taken: empty without a choice))… per turn — even luck's, so review can
    /// re-run steering.
    Deal = 33,
    /// identity[32] ‖ now ‖ lp(state) ‖ acked id[32] (an opponent event this state holds; status 11 while its receipt
    /// is unknown — restored from relays: an ack states a receipt, never a guess) ‖ payload (rest, ≤
    /// crate::event::MAX_PAYLOAD: the app's) → lp(state) ‖ lp(json): the delivery receipt, stating this
    /// player's earliest known receipt of the event; the earliest receipt any own ack stated becomes the next Turn's
    /// received_at. Status 8 for an id naming an own event.
    Ack = 34,
    /// identity[32] ‖ lp(state) ‖ lp(label) ‖ data (rest) → tag[32]: an opaque value both players of the game can
    /// compute and nobody else (the push timer's sequence id: "timer" ‖ seat).
    GameTag = 36,
    /// identity[32] ‖ lp(Offer) ‖ ruleset (rest) → lp(state): this identity's seat in the Offer's game with nothing
    /// signed — the inviter's Offer state, or the taker's game before its Accept (a second device from the link fetches
    /// its own Accept and the events by the view's keys, Applies them, and Accepts only if there are none).
    Join = 37,
    /// identity[32] ‖ lp(state) ‖ count varint ‖ id[32]… (stored events of one author, in the order to apply them) →
    /// what a "share move" link carries (DESIGN §5; base64url in the fragment): author key[32] ‖ count varint ‖ per
    /// event (created_at varint ‖ sig[64] ‖ lp(the NIP-44 payload, its base64 decoded)). A taker who starts shares its
    /// Accept with its opening move (an Offer state applies nothing of a taker's before its Accept). Status 11 for an
    /// event the state doesn't hold, 8 for events of two authors.
    Share = 38,
    /// identity[32] ‖ lp(state) ‖ a link's content (rest, Share's form) → count varint ‖ lp(event)… (Apply's input
    /// form, to Apply in order as usual — at an Offer state the first is the Accept, whose Apply returns the new game:
    /// apply the rest to that). The author key routes it (see Routing); a key no game knows is a starting taker's first
    /// link: try this identity's open Offer states (4 there: not this Offer). Status 7 when the author isn't this
    /// game's.
    Expand = 39,
    /// lp(state) ‖ id[32] (an own stored event) ‖ ms varint (the host's corrected clock, as `now`) → state: this
    /// player's first relay OK of its event (the host calls it when a relay accepts the publish; the earliest stays).
    /// The waiting side's clock counts the opponent's time from it (DESIGN §7: View's deadline, CLAIMABLE). Status 11
    /// for an event that isn't an own stored one, 8 for ms 0 or more than 10 min before the event's signing. The
    /// player's other devices — and this one if it missed the OK — count from when they fetched the event (a late
    /// stand-in; a restore passes its fetch times to Rebuild: Record doesn't carry it); until then, nothing (no claim).
    Published = 40,
    /// identity[32] ‖ lp(state) ‖ lp(move) ‖ returned rack codes (rest: an exchange's) → lp(block 0) ‖ lp(block 1) ‖
    /// lp(transcript) ‖ key[32]: even luck's inputs to this player's move (DESIGN §6b), as engine `Bots.steer` takes
    /// them: the tiles its draw takes with choice 0 and 1, in draw order (block 1 empty: the choice must be 0), the
    /// game so far as crates/rules' Transcript (both players' openings, draws and returns: the opponent's rack is in
    /// it), and the game's luck key (Deal's: steering samples as review does). For the drawer's engine worker only —
    /// never UI state (DESIGN §6). Status 8 under the uniform draw rule, when it isn't this player's turn or the game
    /// is over.
    Steer = 41,
    /// state (rest) → the self-index record (DESIGN §7b; encrypt it to self — the 30.7-KB budget assumes base64 inside
    /// NIP-44): the state in minimal form — no event or ack ids, no signature or receipt on this player's own events
    /// (Rebuild recomputes them and takes records among its blobs), no held events (a restore fetches them) nor what
    /// the caps pushed out (the record marks the game lost instead: HELD where it's read). Its first byte is its
    /// version: the protocol version (a varint < 128), whose module reads it and whose Rebuild is its merge rule
    /// (DESIGN §4: the schema and merge rule frozen behind a version byte). One honest branch of a game fits
    /// (crate::game::RECORD_TURNS ≥ rules::TURN_CAP); status 6 for a record over crate::game::RECORD_BUDGET (a flooding
    /// opponent's forks): write its Stub (op 45) where no record of the game is held yet, and elsewhere keep the last
    /// one written (it holds more) — a state only grows; the game is restored from relays while its events live (400
    /// days). Its bytes follow the order the state stored its events: write it from Rebuild's output (the merge), so
    /// devices holding the same events and receipts write the same record (one merge through the record gives both the
    /// earliest receipts). A merge that shows HELD (a copy's lost mark) is written from the Rebuild with the game's
    /// events HELD asks for, else the mark goes back out and returns with every merge.
    Record = 42,
    /// identity[32] ‖ lp(state) ‖ id[32] → lp(state) ‖ count varint ‖ id[32]… (what went: the event and this player's
    /// declarations at its position — drop them from the outbox too): an own stored event dropped — a move made offline
    /// and never sent, withheld (DESIGN §7b) or off the chain before it went — so the other device's event at its seq
    /// is the head. Status 11 for an id that isn't an own stored event; 2 for an identity that isn't this game's
    /// player; 8 when it can't go, so send it (and what it declared there) as usual: a relay holds it (Published, or
    /// fetched from a relay), the opponent extended or acked it or a declaration at its position, it's an Accept
    /// (discard its whole state instead, as Accept says), this player resigned there (the event or at its position: a
    /// resignation is final), it is or has at its position a declaration that decides the game (the second half of an
    /// agreement, a decline: final too), or a timeout claim against this player would stand without it and not with it
    /// — one the state holds, or one still to come: at the position it answers or at the one the branch shown without
    /// it answers (it beats the claim: DESIGN §7's in-time move). A copy of it arriving later (it was pushed to her
    /// after all) is stored again as usual; a record written meanwhile carries it back to a merge: write none while
    /// it's the head.
    Discard = 43,
    /// identity[32] ‖ now ‖ lp(state) ‖ count varint ‖ id[32]… (this player's events in the game the state doesn't hold
    /// — its acks and notes, other devices' events it never fetched: give every id a relay query by its per-game key
    /// and the opponent's p tag returns — {authors: [keys[me]], #p: [keys[other]]}, View's keys: an inviter's key is
    /// shared by every game of its Offer) → count varint ‖ lp(json)…: NIP-09 deletion requests (kind 5, a `k` tag for
    /// the game kind, no content) signed by this player's per-game key, naming its events the state stores or holds and
    /// then the ones given, at most crate::game::DELETE_IDS a request — DESIGN §1's "Forget me". Relays delete only the
    /// author's own events; the opponent's copies and her state stay, and a game whose events are deleted can't be
    /// restored from relays. None for a state with no own event and none given.
    Delete = 44,
    /// state (rest) → a self-index record of the game cut to its Accept (the Offer, ruleset and taker key with it; an
    /// Offer state's whole): what to write in place of a record over budget (Record's status 6) where no record of the
    /// game is held yet, so another device or a restore knows the game — Rebuild takes it among its blobs like any
    /// record, and the game's events come from relays (a restore fetches them; nothing marks it HELD).
    Stub = 45,
}

impl Op {
    pub fn from_u32(v: u32) -> Option<Op> {
        use Op::*;
        Some(match v {
            1 => PublicKey,
            2 => Info,
            3 => ConversationKey,
            4 => Nip44Encrypt,
            5 => Nip44Decrypt,
            6 => NostrSign,
            7 => NostrVerify,
            9 => FriendKeys,
            10 => SelfTag,
            11 => SelfKey,
            12 => StoreKey,
            13 => Preview,
            14 => IdentityFromPhrase,
            15 => LinkId,
            16 => LinkKeys,
            20 => Offer,
            21 => ReadOffer,
            22 => Accept,
            23 => Apply,
            24 => Move,
            25 => Declare,
            26 => View,
            27 => Note,
            29 => Events,
            30 => LoadWordList,
            31 => Rebuild,
            32 => Check,
            33 => Deal,
            34 => Ack,
            36 => GameTag,
            37 => Join,
            38 => Share,
            39 => Expand,
            40 => Published,
            41 => Steer,
            42 => Record,
            43 => Discard,
            44 => Delete,
            45 => Stub,
            _ => return None,
        })
    }
}

/// Runs one op against `words` (the resident word list, if any); the reply is status ‖ output.
pub fn call(op: u32, input: &[u8], words: Option<&Words>) -> Vec<u8> {
    let mut w = Writer::new();
    w.u8(0);
    match Op::from_u32(op).ok_or(Error::UnknownOp).and_then(|op| run(op, input, words, &mut w)) {
        Ok(()) => w.done(),
        Err(e) => alloc::vec![e as u8],
    }
}

fn opt_seat(s: Option<u8>) -> u8 {
    s.unwrap_or(2)
}

fn terminal(w: &mut Writer, t: &game::Terminal) {
    let (c, s) = t.end.code();
    w.u8(c).u8(s).u8(opt_seat(t.winner)).varint(zz(t.scores[0] as i64)).varint(zz(t.scores[1] as i64)).varint(zz(t.margin));
}

fn ids(w: &mut Writer, ids: &[[u8; 32]]) {
    w.varint(ids.len() as u64);
    for i in ids {
        w.raw(i);
    }
}

fn forks(w: &mut Writer, g: &Game) {
    let f = g.own_forks();
    w.varint(f.len() as u64);
    for (seq, ty, id) in &f {
        w.varint(*seq as u64).u8(*ty).raw(id);
    }
}

fn report(w: &mut Writer, r: &Report) {
    // Bit 1 unused.
    let f = [r.new, false, r.unchecked, r.held, r.new_game].iter().enumerate().fold(0u8, |a, (k, &b)| a | (b as u8) << k);
    w.u8(f).u8(r.ty).u8(r.seat).varint(r.seq as u64).raw(&r.id);
    ids(w, &r.rolled_back);
    w.bytes(&r.app);
    match r.ack {
        Some((x, t)) => w.u8(1).raw(&x).varint(t),
        None => w.u8(0),
    };
    w.bytes(&r.word).varint(r.score as u64);
    w.varint(r.settled.len() as u64);
    for (id, seat, ty, seq) in &r.settled {
        w.raw(id).u8(*seat).u8(*ty).varint(*seq as u64);
    }
    w.varint(r.acks.len() as u64);
    for j in &r.acks {
        w.bytes(j);
    }
    w.varint(r.refused.len() as u64);
    for (id, e) in &r.refused {
        w.u8(*e as u8).raw(id);
    }
}

fn view(w: &mut Writer, v: &game::View) {
    w.varint(v.version).u8(v.me).raw(&v.offer_id).raw(&v.game_id.unwrap_or([0; 32]));
    w.raw(&v.keys[0]).raw(&v.keys[1]).raw(&v.identities[0]).raw(&v.identities[1]);
    w.varint(v.seq as u64).raw(&v.head).varint(v.head_time).u8(opt_seat(v.starter)).u8(opt_seat(v.to_move)).varint(v.flags as u64);
    w.varint(v.bag as u64).varint(v.rack_counts[0] as u64).varint(v.rack_counts[1] as u64).bytes(&v.rack);
    w.varint(zz(v.scores[0] as i64)).varint(zz(v.scores[1] as i64)).bytes(&v.board);
    w.varint(zz(v.banks[0])).varint(zz(v.banks[1])).varint(v.deadline.unwrap_or(0));
    match &v.terminal {
        Some(t) => {
            w.u8(1);
            terminal(w, t);
        }
        None => {
            w.u8(0);
        }
    }
    w.raw(&v.lexicon).bytes(&v.ruleset).u8(v.first);
    v.tc.encode(w);
    w.varint(v.expires).bytes(&v.terms[0]).bytes(&v.terms[1]);
    w.varint(v.moves.len() as u64);
    for t in &v.moves {
        played(w, t);
    }
    match v.acked {
        Some(t) => w.u8(1).varint(t),
        None => w.u8(0),
    };
    w.varint(v.created).varint(zz(v.handicap as i64)).varint(zz(v.komi as i64));
    match v.accept {
        Some((id, key)) => w.u8(1).raw(&id).varint(key),
        None => w.u8(0),
    };
}

fn played(w: &mut Writer, t: &TurnRec) {
    w.u8(t.seat).bytes(&t.mv.encode()).bytes(&t.returned).bytes(&t.word).varint(t.score as u64);
    w.varint(t.created_at).varint(t.received).raw(&t.id);
}

fn blobs<'a>(r: &mut Reader<'a>) -> Result<Vec<&'a [u8]>> {
    let n = r.count(r.remaining())?;
    (0..n).map(|_| r.bytes()).collect()
}

fn run(op: Op, input: &[u8], words: Option<&Words>, w: &mut Writer) -> Result<()> {
    let mut r = Reader::new(input);
    match op {
        Op::PublicKey => {
            let sk = r.arr()?;
            r.end()?;
            w.raw(&secp::public(&sk)?);
        }
        Op::Info => {
            r.end()?;
            w.varint(crate::event::VERSION).varint(crate::event::KIND as u64);
        }
        Op::ConversationKey => {
            let (sk, pk) = (r.arr()?, r.arr()?);
            r.end()?;
            w.raw(&nip44::conversation_key(&sk, &pk)?);
        }
        Op::Nip44Encrypt => {
            let (k, n) = (r.arr()?, r.arr()?);
            w.raw(&nip44::encrypt(&k, &n, r.rest())?);
        }
        Op::Nip44Decrypt => {
            let k = r.arr()?;
            w.raw(&nip44::decrypt(&k, r.rest())?);
        }
        Op::NostrSign => {
            let (sk, aux) = (r.arr()?, r.arr()?);
            let ev = nostr::read_fields(&mut r, secp::public(&sk)?)?;
            r.end()?;
            let (id, sig) = nostr::sign(&sk, &ev, &aux)?;
            w.raw(&nostr::to_json(&ev, &id, &sig));
        }
        Op::NostrVerify => {
            // Any size: the app's own records (self-index, archives) outgrow the game-event cap.
            let (id, sig, pk) = (r.arr()?, r.arr()?, r.arr()?);
            let ev = nostr::read_fields(&mut r, pk)?;
            r.end()?;
            nostr::verify(&ev, &id, &sig)?;
        }
        Op::FriendKeys => {
            let f = keys::friend(&r.arr()?, &r.arr()?)?;
            r.end()?;
            w.raw(&f.conv).raw(&f.sk).raw(&f.pk);
        }
        Op::SelfTag => {
            let id = r.arr()?;
            let label = r.bytes()?;
            w.raw(&keys::self_tag(&id, label, r.rest()));
        }
        Op::SelfKey => {
            let id = r.arr()?;
            r.end()?;
            w.raw(&keys::self_key(&id));
        }
        Op::IdentityFromPhrase => {
            let sk = keys::identity_from_seed(input)?;
            w.raw(&sk).raw(&secp::public(&sk)?);
        }
        Op::Join => {
            let id = r.arr()?;
            let offer = r.bytes()?;
            w.bytes(&Game::join(&id, offer, r.rest())?.encode());
        }
        Op::StoreKey => {
            let sk = keys::store(&r.arr()?)?;
            r.end()?;
            w.raw(&sk).raw(&secp::public(&sk)?);
        }
        Op::Preview => {
            let rules = game::ruleset(r.bytes()?)?;
            let board = r.bytes()?;
            let n = r.count(r.remaining() / 3)?;
            let squares = (0..n).map(|_| Ok((r.u8()?, r.u8()?, r.u8()?))).collect::<Result<Vec<_>>>()?;
            r.end()?;
            if board.len() != rules.layout().area() {
                return Err(Error::Malformed);
            }
            let lexicon = words.and_then(|x| x.lexicon(&rules)).ok_or(Error::Missing)?;
            let (mv, a, valid) = match rules::preview(&rules, &lexicon, board, &squares) {
                Ok(x) => x,
                Err(e) => {
                    w.u8(e as u8);
                    return Ok(());
                }
            };
            w.u8(0).bytes(&mv.encode()).varint(a.score as u64).varint(a.bonus as u64).varint(a.words.len() as u64);
            for (word, ok) in a.words.iter().zip(valid) {
                let labels: Vec<u8> = word.tiles.iter().flat_map(|&c| rules.tiles().board_label(c).as_bytes().to_vec()).collect();
                w.u8(word.down as u8).u8(word.row).u8(word.col).bytes(&word.tiles).bytes(&labels).varint(word.score as u64).u8(ok as u8);
            }
        }
        Op::Offer => {
            let (id, now, nonce, first) = (r.arr()?, r.varint()?, r.arr()?, r.u8()?);
            let handicap = unzz(r.varint()?).clamp(i32::MIN as i64, i32::MAX as i64) as i32;
            let tc = TimeControl::decode(&mut r)?;
            let (expires, terms) = (r.varint()?, r.bytes()?);
            let (g, offer) = Game::offer(&id, now, &nonce, r.rest(), first, handicap, tc, expires, terms)?;
            w.bytes(&g.encode()).bytes(&offer);
        }
        Op::ReadOffer => {
            let now = r.varint()?;
            let offer = r.bytes()?;
            let rs = r.rest();
            let info = game::read_offer(offer, (!rs.is_empty()).then_some(rs))?;
            let o = &info.o;
            w.varint(crate::event::VERSION).raw(&info.id).raw(&o.inviter).raw(&o.identity).raw(&o.ruleset).u8(o.first);
            o.tc.encode(w);
            w.varint(o.expires).bytes(&o.terms);
            w.u8((now / 1000 > o.expires) as u8).u8(info.rules.is_some() as u8).varint(o.created).varint(zz(o.handicap as i64));
        }
        Op::Accept => {
            let (id, now) = (r.arr()?, r.varint()?);
            let (terms, offer) = (r.bytes()?, r.bytes()?);
            let (g, ev) = Game::accept(&id, now, offer, r.rest(), terms)?;
            w.bytes(&g.encode()).bytes(&ev.json);
        }
        Op::Apply => {
            let (id, now, received) = (r.arr()?, r.varint()?, r.varint()?);
            let mut g = Game::decode(r.bytes()?)?;
            let ack = match r.u8()? {
                0 => None,
                1 => Some(r.bytes()?),
                _ => return Err(Error::Malformed),
            };
            let rep = g.apply(&id, now, received, r.rest(), words, ack)?;
            w.bytes(&g.encode());
            report(w, &rep);
            forks(w, &g);
        }
        Op::Move => {
            let (id, now, dry) = (r.arr()?, r.varint()?, r.u8()?);
            let mut g = Game::decode(r.bytes()?)?;
            let mv = Move::decode(r.bytes()?).map_err(|_| Error::Malformed)?;
            let (returned, choice) = (r.bytes()?, r.u8()?);
            r.end()?;
            if dry > 1 || choice > 1 {
                return Err(Error::Malformed);
            }
            let (score, ev) = g.make_move(&id, now, &mv, returned, choice == 1, words, dry == 1)?;
            w.varint(score as u64);
            match ev {
                Some(ev) => w.bytes(&g.encode()).bytes(&ev.json),
                None => w.bytes(&[]).bytes(&[]),
            };
        }
        Op::Declare => {
            let (id, now, what) = (r.arr()?, r.varint()?, r.u8()?);
            let mut g = Game::decode(r.rest())?;
            let ev = g.declare(&id, now, what)?;
            w.bytes(&g.encode()).bytes(&ev.json);
        }
        Op::View => {
            let (id, now) = (r.arr()?, r.varint()?);
            view(w, &Game::decode(r.rest())?.view(&id, now)?);
        }
        Op::Note => {
            let (id, now) = (r.arr()?, r.varint()?);
            let g = Game::decode(r.bytes()?)?;
            w.raw(&g.note(&id, now, r.rest())?.json);
        }
        Op::Ack => {
            let (id, now) = (r.arr()?, r.varint()?);
            let mut g = Game::decode(r.bytes()?)?;
            let target = r.arr()?;
            let ev = g.ack(&id, now, &target, r.rest())?;
            w.bytes(&g.encode()).bytes(&ev.json);
        }
        Op::Events => {
            let id = r.arr()?;
            let evs = Game::decode(r.rest())?.events(&id)?;
            w.varint(evs.len() as u64);
            for e in &evs {
                w.bytes(e);
            }
        }
        Op::LoadWordList => {
            // The ABI layer keeps the list resident; here only its hash is computed.
            w.raw(&rules::word_list_hash(input));
        }
        Op::Rebuild => {
            let (id, now) = (r.arr()?, r.varint()?);
            let bl = blobs(&mut r)?;
            let n = r.count(r.remaining())?;
            let evs = (0..n).map(|_| Ok((r.bytes()?, r.varint()?))).collect::<Result<Vec<_>>>()?;
            r.end()?;
            let (g, refused) = Game::rebuild(&id, now, &bl, &evs, words)?;
            w.bytes(&g.encode());
            w.varint(refused.len() as u64);
            for (x, status) in &refused {
                w.u8(*status as u8).raw(x);
            }
            forks(w, &g);
        }
        Op::Check => {
            let id = r.arr()?;
            let mut g = Game::decode(r.rest())?;
            let refused = g.check(&id, words.ok_or(Error::Missing)?)?;
            w.bytes(&g.encode()).varint(refused.len() as u64);
            for (x, status) in &refused {
                w.u8(*status as u8).raw(x);
            }
        }
        Op::Deal => {
            let id = r.arr()?;
            let d = Game::decode(r.rest())?.deal(&id)?;
            w.raw(&d.game_id).u8(d.starter);
            terminal(w, &d.terminal);
            w.bytes(&d.transcript.encode()).varint(d.times.len() as u64);
            for (c, rcv) in &d.times {
                w.varint(*c).varint(*rcv);
            }
            w.raw(&d.luck).varint(d.choices.len() as u64);
            for (c, other) in &d.choices {
                w.u8(*c as u8).bytes(other);
            }
        }
        Op::Share => {
            let id = r.arr()?;
            let g = Game::decode(r.bytes()?)?;
            let n = r.count(r.remaining() / 32)?;
            let ids = (0..n).map(|_| r.arr()).collect::<Result<Vec<_>>>()?;
            r.end()?;
            w.raw(&g.share(&id, &ids)?);
        }
        Op::Expand => {
            let id = r.arr()?;
            let g = Game::decode(r.bytes()?)?;
            let evs = g.expand(&id, r.rest())?;
            w.varint(evs.len() as u64);
            for e in &evs {
                w.bytes(e);
            }
        }
        Op::Published => {
            let mut g = Game::decode(r.bytes()?)?;
            let (id, ms) = (r.arr()?, r.varint()?);
            r.end()?;
            g.published(&id, ms)?;
            w.raw(&g.encode());
        }
        Op::Steer => {
            let id = r.arr()?;
            let g = Game::decode(r.bytes()?)?;
            let mv = Move::decode(r.bytes()?).map_err(|_| Error::Malformed)?;
            let ([b0, b1], t, key) = g.steer(&id, &mv, r.rest())?;
            w.bytes(&b0).bytes(&b1).bytes(&t.encode()).raw(&key);
        }
        Op::LinkId => {
            w.raw(&crate::hash::h("link", &[r.rest()])[..16]);
        }
        Op::LinkKeys => {
            let k: [u8; 16] = r.arr()?;
            r.end()?;
            w.raw(&crate::hash::h("offer-tag", &[&k])).raw(&crate::hash::kdf::<32>(&k, "offer", &[]));
        }
        Op::Record => {
            w.raw(&Game::decode(r.rest())?.record()?);
        }
        Op::Stub => {
            w.raw(&Game::decode(r.rest())?.stub()?);
        }
        Op::Discard => {
            let id = r.arr()?;
            let mut g = Game::decode(r.bytes()?)?;
            let ev = r.arr()?;
            r.end()?;
            let gone = g.discard(&id, &ev)?;
            w.bytes(&g.encode());
            ids(w, &gone);
        }
        Op::Delete => {
            let (id, now) = (r.arr()?, r.varint()?);
            let g = Game::decode(r.bytes()?)?;
            let n = r.count(r.remaining() / 32)?;
            let extra = (0..n).map(|_| r.arr()).collect::<Result<Vec<[u8; 32]>>>()?;
            r.end()?;
            let evs = g.delete(&id, now, &extra)?;
            w.varint(evs.len() as u64);
            for j in &evs {
                w.bytes(j);
            }
        }
        Op::GameTag => {
            let id = r.arr()?;
            let g = Game::decode(r.bytes()?)?;
            let label = r.bytes()?;
            w.raw(&g.game_tag(&id, label, r.rest())?);
        }
    }
    Ok(())
}
