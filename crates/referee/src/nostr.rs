//! Nostr envelopes (NIP-01): the event id preimage serialised exactly as the NIP says (no whitespace; only \n \" \\ \r
//! \t \b \f escaped, everything else verbatim), BIP-340 signatures over the id. The host parses relay JSON itself and
//! hands the fields over in binary; [`to_json`] writes the wire form (other control characters as \u00XX there, which
//! parses back to the same string, so the id is unaffected).
use crate::codec::{Reader, Writer};
use crate::{Error, Result, hash, secp};
use alloc::vec::Vec;

pub struct Event<'a> {
    pub pubkey: [u8; 32],
    pub created_at: u64,
    pub kind: u16,
    /// Each tag is a list of UTF-8 strings.
    pub tags: Vec<Vec<&'a [u8]>>,
    pub content: &'a [u8],
}

/// Binary form used across the ABI: pubkey[32] ‖ created_at ‖ kind ‖ tag count ‖ (string count ‖ strings…)… ‖
/// content, with varint counts and varint-length-prefixed UTF-8 strings.
pub fn read_fields<'a>(r: &mut Reader<'a>, pubkey: [u8; 32]) -> Result<Event<'a>> {
    let created_at = r.varint()?;
    let kind = u16::try_from(r.varint()?).map_err(|_| Error::Malformed)?;
    let n = r.count(r.remaining())?;
    let mut tags = Vec::with_capacity(n);
    for _ in 0..n {
        let m = r.count(r.remaining())?;
        let mut tag = Vec::with_capacity(m);
        for _ in 0..m {
            tag.push(utf8(r.bytes()?)?);
        }
        tags.push(tag);
    }
    let content = utf8(r.bytes()?)?;
    Ok(Event { pubkey, created_at, kind, tags, content })
}

fn utf8(b: &[u8]) -> Result<&[u8]> {
    core::str::from_utf8(b).map(|_| b).map_err(|_| Error::Malformed)
}

const HEX: &[u8; 16] = b"0123456789abcdef";

pub fn hex(out: &mut Vec<u8>, b: &[u8]) {
    for &x in b {
        out.push(HEX[(x >> 4) as usize]);
        out.push(HEX[(x & 15) as usize]);
    }
}

pub fn decimal(out: &mut Vec<u8>, mut v: u64) {
    let mut d = [0u8; 20];
    let mut i = d.len();
    loop {
        i -= 1;
        d[i] = b'0' + (v % 10) as u8;
        v /= 10;
        if v == 0 {
            break;
        }
    }
    out.extend_from_slice(&d[i..]);
}

/// `json` additionally escapes the remaining control characters (wire form); the id preimage leaves them verbatim.
fn string(out: &mut Vec<u8>, s: &[u8], json: bool) {
    out.push(b'"');
    for &c in s {
        match c {
            b'\n' => out.extend_from_slice(b"\\n"),
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x0c => out.extend_from_slice(b"\\f"),
            c if json && c < 0x20 => {
                out.extend_from_slice(b"\\u00");
                hex(out, &[c]);
            }
            c => out.push(c),
        }
    }
    out.push(b'"');
}

fn tags(out: &mut Vec<u8>, ev: &Event, json: bool) {
    out.push(b'[');
    for (i, t) in ev.tags.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.push(b'[');
        for (j, s) in t.iter().enumerate() {
            if j > 0 {
                out.push(b',');
            }
            string(out, s, json);
        }
        out.push(b']');
    }
    out.push(b']');
}

pub fn id(ev: &Event) -> [u8; 32] {
    let mut s = Vec::with_capacity(160 + ev.content.len());
    s.extend_from_slice(b"[0,\"");
    hex(&mut s, &ev.pubkey);
    s.extend_from_slice(b"\",");
    decimal(&mut s, ev.created_at);
    s.push(b',');
    decimal(&mut s, ev.kind as u64);
    s.push(b',');
    tags(&mut s, ev, false);
    s.push(b',');
    string(&mut s, ev.content, false);
    s.push(b']');
    hash::sha256(&s)
}

/// Signs with `sk` (whose x-only key must be `ev.pubkey`) and returns (id, sig).
pub fn sign(sk: &[u8; 32], ev: &Event, aux: &[u8; 32]) -> Result<([u8; 32], [u8; 64])> {
    if secp::public(sk)? != ev.pubkey {
        return Err(Error::BadKey);
    }
    let id = id(ev);
    Ok((id, secp::sign(sk, &id, aux)?))
}

pub fn verify(ev: &Event, claimed_id: &[u8; 32], sig: &[u8; 64]) -> Result<[u8; 32]> {
    let id = id(ev);
    if &id != claimed_id {
        return Err(Error::BadSignature);
    }
    secp::verify(&ev.pubkey, &id, sig)?;
    Ok(id)
}

/// The event as relay JSON: {"id","pubkey","created_at","kind","tags","content","sig"}.
pub fn to_json(ev: &Event, id: &[u8; 32], sig: &[u8; 64]) -> Vec<u8> {
    let mut s = Vec::with_capacity(400 + ev.content.len());
    s.extend_from_slice(b"{\"id\":\"");
    hex(&mut s, id);
    s.extend_from_slice(b"\",\"pubkey\":\"");
    hex(&mut s, &ev.pubkey);
    s.extend_from_slice(b"\",\"created_at\":");
    decimal(&mut s, ev.created_at);
    s.extend_from_slice(b",\"kind\":");
    decimal(&mut s, ev.kind as u64);
    s.extend_from_slice(b",\"tags\":");
    tags(&mut s, ev, true);
    s.extend_from_slice(b",\"content\":");
    string(&mut s, ev.content, true);
    s.extend_from_slice(b",\"sig\":\"");
    hex(&mut s, sig);
    s.extend_from_slice(b"\"}");
    s
}

/// Writes the binary field form read by [`read_fields`] (after the pubkey).
pub fn write_fields(w: &mut Writer, ev: &Event) {
    w.varint(ev.created_at).varint(ev.kind as u64).varint(ev.tags.len() as u64);
    for t in &ev.tags {
        w.varint(t.len() as u64);
        for s in t {
            w.bytes(s);
        }
    }
    w.bytes(ev.content);
}
