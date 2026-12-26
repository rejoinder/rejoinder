//! Game messages (DESIGN §5). The Offer is a signed blob that travels in the invite link or QR, inside an app-encrypted
//! friend note, or encrypted in a short link's record (ops.rs LinkKeys) — never as a game event; everything after it is
//! a Nostr event — the signed Nostr event is the game event — of our regular kind, signed by its author's per-game key,
//! `created_at` = signing time, identified by its Nostr id, tags [["p", the other per-game key]] (+ ["e", ref] on an
//! ack) + ["expiration", created_at + TTL] (NIP-40: chain events and metas 400 days, acks and notes 60), content =
//! NIP-44 v2 under the two per-game keys' conversation key of base64(body), nonce MAC(KDF(conv, "nonce"), [created_at,
//! body]), BIP-340 aux = 0. An event is thus a pure function of (keys, created_at, body); receivers refuse any other
//! encoding, so ids are recomputable from the compact form (created_at, sig, body).
//!
//! body = version varint (the game's: every event of a game is its module's, DESIGN §4) ‖ type u8 ‖ fields (integers
//! are varints; `lp` = varint length ‖ bytes; times in ms unless said otherwise):
//! - OFFER   nonce[32] ‖ settings ‖ inviter key[32] ‖ attestation[64]; settings = ruleset id[32] (crates/rules
//!   `Ruleset::hash`; its bytes travel beside the Offer) ‖ first u8 (0 coin, 1 inviter, 2 taker) ‖ handicap zz varint
//!   (half-points to the taker; negative: to the inviter; |h| ≤ 2000) ‖ time control ‖ created (unix s: the Accept may
//!   be signed no earlier, less an hour) ‖ expires (unix s, ≤ created + 7 days) ‖ identity[32] ‖ lp(app terms, ≤
//!   MAX_TERMS: the app's, opaque here, its first byte the terms format's version — DESIGN §4). Offer id = H("offer",
//!   [version, nonce, settings]) — before the inviter's key exists, since that key derives from it.
//! - ACCEPT  seq (1) ‖ prev (the Offer id) ‖ identity[32] ‖ attestation[64] ‖ lp(app terms, ≤ MAX_TERMS, as an Offer's)
//! - TURN    seq ‖ prev ‖ received_at (ms: the mover's first receipt of `prev` — the earliest its devices and acks know;
//!   0 when it can't know, after a restore, and in untimed games) ‖ lp(move, crates/rules encoding) ‖ lp(returned rack
//!   codes, ascending; empty unless an exchange) ‖ choice u8 (even luck's block, DESIGN §6b: 1 draws bag[n..2n] instead of bag[0..n]; the
//!   drawer's page picks it, unverified; must be 0 under the uniform draw rule, when nothing is drawn, or when the bag
//!   holds fewer than 2n tiles)
//! - RESIGN  seq ‖ prev (the head as seen) ‖ reason u8 (0 resigned, 1 concedes a claim)
//! - ABORT   seq ‖ prev (the head it proposes at) ‖ reason u8 (0 propose, decline or withdraw; 3 propose ending now,
//!   scores standing — both seats' at one position end it so; 1 surplus, 2 switched:
//!   the inviter's only, before its first Turn, ending the game with no result — DESIGN §6)
//! - NOTE    payload (rest, ≤ MAX_PAYLOAD): chat, nudges — app data, never stored
//! - ACK     acked id[32] ‖ received (ms: this player's earliest known receipt) ‖ payload (rest, ≤ MAX_PAYLOAD: the app's)
//! - CLAIM   seq ‖ prev (the head claimed at): the waiting player claims the mover's timeout (DESIGN §7)
//! - END     seq ‖ prev ‖ received_at (as a TURN's): in place of a move, the mover ends the game with scores standing
//!   once the previous turns were scoreless (DESIGN §2: rules Game::claim_end); a chain link
//!
//! Attestation = the identity's BIP-340 signature (aux 0) of H("attest", [role (0 inviter, 1 taker), Offer id, per-game
//! key]): it binds the per-game key to a friend and authenticates the Offer's settings.
use crate::clock::TimeControl;
use crate::codec::{Reader, Writer, unzz, zz};
use crate::hash::{h, kdf, mac};
use crate::{Error, Result, b64, keys, nip44, nostr, secp};
use alloc::vec;
use alloc::vec::Vec;
use rules::Move;

/// The protocol version this module creates and plays games of; it reads no other.
pub const VERSION: u64 = 1;
/// Our regular kind (unregistered in the NIPs list; relays accept it with fresh keys: PROBES.md 2026-10-24).
pub const KIND: u16 = 4242;
/// A pushed event must stay under DESIGN §5's 2 KB push budget with room for the push envelope: these caps keep the
/// largest Accept, note and ack JSON under 1.8 KB (measured: an Accept at the terms cap, 1729 B; an ack at the payload
/// cap, 1634 B). The app's terms carry the player's name, relay-list hash, link topic, push endpoint and the hashes of
/// the game's accounting module and leave table (DESIGN §4, §6b).
pub const MAX_TERMS: usize = 512;
pub const MAX_PAYLOAD: usize = 512;
/// Every game event must fit a push (DESIGN §5, ≤ 2 KB of JSON; the largest, an Accept at the terms cap, is 1729 B),
/// so these caps sit just above what any event body reaches (an Accept with full terms is ≈0.65 KB; an Offer, not an
/// event but bounded by it in a record, 729 B with full terms).
pub const MAX_BODY: usize = 1024;
/// The largest handicap (half-points).
pub const MAX_HANDICAP: u64 = 2000;

/// Content longer than this can't hold a body of MAX_BODY (NIP-44 v2 of its base64), so it isn't decrypted.
const MAX_CONTENT: usize = 2304;
/// An event (id ‖ sig ‖ pubkey ‖ fields) longer than this isn't read: room for MAX_CONTENT and a few more tags, so
/// nothing an opponent signs can bloat a state.
const MAX_RAW: usize = 3072;
/// Later than this (unix s, ≈ year 36800) a created_at is no time at all.
const MAX_CREATED: u64 = 1 << 40;

pub mod ty {
    pub const OFFER: u8 = 1;
    pub const ACCEPT: u8 = 2;
    pub const TURN: u8 = 3;
    pub const RESIGN: u8 = 4;
    pub const ABORT: u8 = 5;
    pub const NOTE: u8 = 7;
    pub const ACK: u8 = 8;
    pub const CLAIM: u8 = 9;
    pub const END: u8 = 10;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub nonce: [u8; 32],
    pub ruleset: [u8; 32],
    pub first: u8,
    /// Half-points credited to the taker at the end (negative: to the inviter); 0 for an even game.
    pub handicap: i32,
    pub tc: TimeControl,
    pub created: u64,
    pub expires: u64,
    pub identity: [u8; 32],
    pub terms: Vec<u8>,
    pub inviter: [u8; 32],
    pub attestation: [u8; 64],
}

impl Offer {
    fn write_settings(&self, w: &mut Writer) {
        w.raw(&self.ruleset).u8(self.first).varint(zz(self.handicap as i64));
        self.tc.encode(w);
        w.varint(self.created).varint(self.expires).raw(&self.identity).bytes(&self.terms);
    }

    pub fn id(&self, version: u64) -> [u8; 32] {
        let mut s = Writer::new();
        self.write_settings(&mut s);
        h("offer", &[&crate::hash::varint(version), &self.nonce, &s.done()])
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Body {
    Offer(Offer),
    Accept { identity: [u8; 32], attestation: [u8; 64], terms: Vec<u8> },
    Turn { received: u64, mv: Move, returned: Vec<u8>, choice: bool },
    Resign { reason: u8 },
    Abort { reason: u8 },
    Note { payload: Vec<u8> },
    Ack { reference: [u8; 32], received: u64, payload: Vec<u8> },
    Claim,
    End { received: u64 },
}

/// A parsed body: chain position (seq 0 and a zero prev where the type has none) and fields.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Parsed {
    pub version: u64,
    pub seq: u32,
    pub prev: [u8; 32],
    pub body: Body,
}

fn chained(t: u8) -> bool {
    !matches!(t, ty::OFFER | ty::NOTE | ty::ACK)
}

impl Parsed {
    pub fn ty(&self) -> u8 {
        match self.body {
            Body::Offer(_) => ty::OFFER,
            Body::Accept { .. } => ty::ACCEPT,
            Body::Turn { .. } => ty::TURN,
            Body::Resign { .. } => ty::RESIGN,
            Body::Abort { .. } => ty::ABORT,
            Body::Note { .. } => ty::NOTE,
            Body::Ack { .. } => ty::ACK,
            Body::Claim => ty::CLAIM,
            Body::End { .. } => ty::END,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::new();
        w.varint(self.version).u8(self.ty());
        if chained(self.ty()) {
            w.varint(self.seq as u64).raw(&self.prev);
        }
        match &self.body {
            Body::Offer(o) => {
                w.raw(&o.nonce);
                o.write_settings(&mut w);
                w.raw(&o.inviter).raw(&o.attestation);
            }
            Body::Accept { identity, attestation, terms } => {
                w.raw(identity).raw(attestation).bytes(terms);
            }
            Body::Turn { received, mv, returned, choice } => {
                w.varint(*received).bytes(&mv.encode()).bytes(returned).u8(*choice as u8);
            }
            Body::Resign { reason } | Body::Abort { reason } => {
                w.u8(*reason);
            }
            Body::Note { payload } => {
                w.raw(payload);
            }
            Body::End { received } => {
                w.varint(*received);
            }
            Body::Ack { reference, received, payload } => {
                w.raw(reference).varint(*received).raw(payload);
            }
            Body::Claim => {}
        }
        w.done()
    }

    /// Strict: only bytes `encode` produces. Err(UnknownVersion) for another protocol version (another module's);
    /// Malformed for anything else wrong.
    pub fn decode(bytes: &[u8]) -> Result<Parsed> {
        if bytes.len() > MAX_BODY {
            return Err(Error::Malformed);
        }
        let mut r = Reader::new(bytes);
        let version = r.varint()?;
        if version != VERSION {
            return Err(Error::UnknownVersion);
        }
        let t = r.u8()?;
        let (seq, prev) = if chained(t) { (r.u32()?, r.arr()?) } else { (0, [0; 32]) };
        let terms = |r: &mut Reader| r.bytes().and_then(|b| if b.len() <= MAX_TERMS { Ok(b.to_vec()) } else { Err(Error::Malformed) });
        let body = match t {
            ty::OFFER => {
                let (nonce, ruleset, first) = (r.arr()?, r.arr()?, r.u8()?);
                let handicap = unzz(r.varint()?);
                if handicap.unsigned_abs() > MAX_HANDICAP {
                    return Err(Error::Malformed);
                }
                let handicap = handicap as i32;
                let tc = TimeControl::decode(&mut r)?;
                let (created, expires, identity) = (r.varint()?, r.varint()?, r.arr()?);
                let terms = terms(&mut r)?;
                if first > 2 {
                    return Err(Error::Malformed);
                }
                Body::Offer(Offer { nonce, ruleset, first, handicap, tc, created, expires, identity, terms, inviter: r.arr()?, attestation: r.arr()? })
            }
            ty::ACCEPT => Body::Accept { identity: r.arr()?, attestation: r.arr()?, terms: terms(&mut r)? },
            ty::TURN => {
                let received = r.varint()?;
                let mv = Move::decode(r.bytes()?).map_err(|_| Error::Malformed)?;
                let returned = r.bytes()?;
                let choice = r.u8()?;
                // No rack holds more.
                if returned.len() > 16 || choice > 1 {
                    return Err(Error::Malformed);
                }
                Body::Turn { received, mv, returned: returned.to_vec(), choice: choice == 1 }
            }
            ty::RESIGN => Body::Resign { reason: r.u8()? },
            ty::ABORT => Body::Abort { reason: r.u8()? },
            ty::NOTE => Body::Note { payload: r.rest().to_vec() },
            ty::ACK => Body::Ack { reference: r.arr()?, received: r.varint()?, payload: r.rest().to_vec() },
            ty::CLAIM => Body::Claim,
            ty::END => Body::End { received: r.varint()? },
            _ => return Err(Error::Malformed),
        };
        r.end()?;
        if let Body::Note { payload } | Body::Ack { payload, .. } = &body
            && payload.len() > MAX_PAYLOAD
        {
            return Err(Error::Malformed);
        }
        if matches!(body, Body::Resign { reason: 2.. } | Body::Abort { reason: 4.. }) {
            return Err(Error::Malformed);
        }
        let p = Parsed { version, seq, prev, body };
        // One encoding per body (varints are minimal already; this catches the rest).
        if p.encode() != bytes {
            return Err(Error::Malformed);
        }
        Ok(p)
    }
}

/// The content of an event: NIP-44 v2 of base64(body) with the derived nonce (keyed apart from conv, which is also
/// NIP-44's HKDF key).
pub fn content(conv: &[u8; 32], created_at: u64, body: &[u8]) -> Result<Vec<u8>> {
    let nonce = mac(&kdf(conv, "nonce", &[]), &[&crate::hash::varint(created_at), body]);
    nip44::encrypt(conv, &nonce, &b64::encode(body))
}

/// The body inside an event's content (a game event is NIP-44 v2: any other version is Malformed).
pub fn open(conv: &[u8; 32], content: &[u8]) -> Result<Vec<u8>> {
    if content.len() > MAX_CONTENT {
        return Err(Error::Malformed);
    }
    let text = nip44::decrypt(conv, content).map_err(|e| if e == Error::UnknownVersion { Error::Malformed } else { e })?;
    let body = b64::decode(&text)?;
    if body.len() > MAX_BODY {
        return Err(Error::Malformed);
    }
    Ok(body)
}

/// NIP-40 lifetimes (s): moves and the rest of the chain outlive nearly every game; acks and notes only its next weeks.
/// A game whose events have expired (one older than 400 days) is restored from its self-index record — the compact
/// transcript, which holds every event — never from relays, which drop and refuse expired events.
pub fn ttl(t: u8) -> u64 {
    if matches!(t, ty::NOTE | ty::ACK) { 60 * 86_400 } else { 400 * 86_400 }
}

pub fn tags(other: &[u8; 32], reference: Option<&[u8; 32]>, expiration: u64) -> Vec<Vec<Vec<u8>>> {
    let hex = |b: &[u8; 32]| {
        let mut s = Vec::with_capacity(64);
        nostr::hex(&mut s, b);
        s
    };
    let mut t = vec![vec![b"p".to_vec(), hex(other)]];
    if let Some(r) = reference {
        t.push(vec![b"e".to_vec(), hex(r)]);
    }
    let mut x = Vec::new();
    nostr::decimal(&mut x, expiration);
    t.push(vec![b"expiration".to_vec(), x]);
    t
}

/// A signed event: its id and relay JSON.
pub struct Signed {
    pub id: [u8; 32],
    pub sig: [u8; 64],
    pub json: Vec<u8>,
}

/// What an event is made of, besides its author's key.
pub struct Spec<'a> {
    pub kind: u16,
    pub created_at: u64,
    pub other: &'a [u8; 32],
    pub conv: &'a [u8; 32],
    pub reference: Option<&'a [u8; 32]>,
    pub body: &'a [u8],
}

struct Built {
    tags: Vec<Vec<Vec<u8>>>,
    content: Vec<u8>,
}

impl Built {
    fn new(s: &Spec) -> Result<Built> {
        let mut r = Reader::new(s.body);
        let t = r.varint().and_then(|_| r.u8()).map_err(|_| Error::Malformed)?;
        Ok(Built { tags: tags(s.other, s.reference, s.created_at.saturating_add(ttl(t))), content: content(s.conv, s.created_at, s.body)? })
    }
    fn event(&self, pubkey: [u8; 32], s: &Spec) -> nostr::Event<'_> {
        nostr::Event { pubkey, created_at: s.created_at, kind: s.kind, tags: self.tags.iter().map(|t| t.iter().map(|x| &x[..]).collect()).collect(), content: &self.content }
    }
}

/// Builds and signs an event with `sk` (deterministic: aux 0).
pub fn seal(sk: &[u8; 32], s: &Spec) -> Result<Signed> {
    let b = Built::new(s)?;
    let key = secp::signing_key(sk)?;
    let ev = b.event(key.verifying_key().to_bytes().into(), s);
    let id = nostr::id(&ev);
    let sig = secp::sign_with(&key, &id, &[0; 32])?;
    Ok(Signed { id, sig, json: nostr::to_json(&ev, &id, &sig) })
}

/// A stored event as relay JSON.
pub fn json(pubkey: &[u8; 32], s: &Spec, sig: &[u8; 64]) -> Result<Vec<u8>> {
    let b = Built::new(s)?;
    let ev = b.event(*pubkey, s);
    Ok(nostr::to_json(&ev, &nostr::id(&ev), sig))
}

/// A stored event in the form Apply takes (id ‖ sig ‖ pubkey ‖ fields).
pub fn raw(pubkey: &[u8; 32], s: &Spec, sig: &[u8; 64]) -> Result<Vec<u8>> {
    let b = Built::new(s)?;
    let ev = b.event(*pubkey, s);
    let mut w = Writer::new();
    w.raw(&nostr::id(&ev)).raw(sig).raw(pubkey);
    nostr::write_fields(&mut w, &ev);
    Ok(w.done())
}

/// An incoming event as the host hands it over: id[32] ‖ sig[64] ‖ pubkey[32] ‖ Nostr fields (see crate::nostr).
pub struct Incoming<'a> {
    pub id: [u8; 32],
    pub sig: [u8; 64],
    pub ev: nostr::Event<'a>,
    /// The bytes exactly as given (kept for held events).
    pub raw: &'a [u8],
}

impl<'a> Incoming<'a> {
    /// Parses and verifies the id and signature.
    pub fn read(raw: &'a [u8]) -> Result<Incoming<'a>> {
        if raw.len() > MAX_RAW {
            return Err(Error::Malformed);
        }
        let mut r = Reader::new(raw);
        let (id, sig, pubkey) = (r.arr()?, r.arr()?, r.arr()?);
        let ev = nostr::read_fields(&mut r, pubkey)?;
        r.end()?;
        if ev.created_at > MAX_CREATED {
            return Err(Error::Malformed);
        }
        nostr::verify(&ev, &id, &sig)?;
        Ok(Incoming { id, sig, ev, raw })
    }

    /// The plaintext body.
    pub fn body(&self, conv: &[u8; 32]) -> Result<Vec<u8>> {
        open(conv, self.ev.content)
    }

    /// Whether this is exactly the event `spec` describes (kind, tags and content in their one encoding).
    pub fn canonical(&self, s: &Spec) -> Result<bool> {
        if self.ev.kind != s.kind || self.ev.created_at != s.created_at {
            return Ok(false);
        }
        let b = Built::new(s)?;
        let same_tags = b.tags.len() == self.ev.tags.len() && b.tags.iter().zip(&self.ev.tags).all(|(a, x)| a.len() == x.len() && a.iter().zip(x).all(|(p, q)| p[..] == q[..]));
        Ok(same_tags && b.content == self.ev.content)
    }
}

/// The identity's attestation of a per-game key.
pub fn attest(identity: &[u8; 32], role: u8, offer: &[u8; 32], key: &[u8; 32]) -> Result<[u8; 64]> {
    secp::sign(identity, &keys::attest_msg(role, offer, key), &[0; 32])
}

pub fn check_attestation(identity: &[u8; 32], sig: &[u8; 64], role: u8, offer: &[u8; 32], key: &[u8; 32]) -> Result<()> {
    secp::verify(identity, &keys::attest_msg(role, offer, key), sig).map_err(|_| Error::Illegal)
}
