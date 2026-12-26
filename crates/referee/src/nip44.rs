//! NIP-44 version 2 as specified (nostr-protocol/nips 44.md, read 2026-10-24) for plaintexts up to 65535 bytes — the
//! spec's ≥65536-byte extended length prefix isn't implemented: game events are far smaller, and the app's own records
//! stay under it too (split one that wouldn't). Recheck: when 44.md or paulmillr/nip44's vectors change.
use crate::{Error, Result, b64, secp};
use alloc::vec::Vec;
use chacha20::ChaCha20;
use chacha20::cipher::{KeyIvInit, StreamCipher};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

/// Plaintexts above this are refused (BadLength): the 2-byte length prefix's range.
pub const MAX_PLAINTEXT: usize = 65535;

pub fn conversation_key(sk: &[u8; 32], pk: &[u8; 32]) -> Result<[u8; 32]> {
    Ok(conversation_from_x(&secp::ecdh_x(sk, pk)?))
}

/// The conversation key from the shared x coordinate (for callers that also need the ECDH for something else).
pub fn conversation_from_x(x: &[u8; 32]) -> [u8; 32] {
    let (prk, _) = Hkdf::<Sha256>::extract(Some(b"nip44-v2"), x);
    prk.into()
}

fn message_keys(conv: &[u8; 32], nonce: &[u8; 32]) -> ([u8; 32], [u8; 12], [u8; 32]) {
    let hk = Hkdf::<Sha256>::from_prk(conv).expect("32-byte PRK");
    let mut okm = [0u8; 76];
    hk.expand(nonce, &mut okm).expect("76 <= 255*32");
    let mut k = [0u8; 32];
    let mut n = [0u8; 12];
    let mut h = [0u8; 32];
    k.copy_from_slice(&okm[..32]);
    n.copy_from_slice(&okm[32..44]);
    h.copy_from_slice(&okm[44..]);
    (k, n, h)
}

pub fn padded_len(len: u64) -> u64 {
    if len <= 32 {
        return 32;
    }
    let next_power = 1u64 << (64 - (len - 1).leading_zeros());
    let chunk = if next_power <= 256 { 32 } else { next_power / 8 };
    chunk * ((len - 1) / chunk + 1)
}

fn mac(key: &[u8; 32], nonce: &[u8; 32], ct: &[u8]) -> Hmac<Sha256> {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("any key length");
    m.update(nonce);
    m.update(ct);
    m
}

/// `plaintext` must be UTF-8 (the spec encrypts strings).
pub fn encrypt(conv: &[u8; 32], nonce: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>> {
    let len = plaintext.len();
    if len == 0 || len > MAX_PLAINTEXT {
        return Err(Error::BadLength);
    }
    core::str::from_utf8(plaintext).map_err(|_| Error::Malformed)?;
    let (ck, cn, hk) = message_keys(conv, nonce);
    let mut buf = Vec::with_capacity(1 + 32 + 2 + padded_len(len as u64) as usize + 32);
    buf.push(2);
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(&(len as u16).to_be_bytes());
    buf.extend_from_slice(plaintext);
    buf.resize(buf.len() + (padded_len(len as u64) as usize - len), 0);
    let ct = &mut buf[33..];
    ChaCha20::new(&ck.into(), &cn.into()).apply_keystream(ct);
    let tag = mac(&hk, nonce, ct).finalize().into_bytes();
    buf.extend_from_slice(&tag);
    Ok(b64::encode(&buf))
}

pub fn decrypt(conv: &[u8; 32], payload: &[u8]) -> Result<Vec<u8>> {
    if payload.is_empty() || payload[0] == b'#' {
        return Err(Error::UnknownVersion);
    }
    // Largest payload a MAX_PLAINTEXT message can produce, so nothing bigger is decoded.
    let max_b64 = (65 + 2 + padded_len(MAX_PLAINTEXT as u64) as usize).div_ceil(3) * 4;
    if payload.len() < 132 || payload.len() > max_b64 {
        return Err(Error::BadLength);
    }
    let data = b64::decode(payload)?;
    if data.len() < 99 {
        return Err(Error::BadLength);
    }
    if data[0] != 2 {
        return Err(Error::UnknownVersion);
    }
    let mut nonce = [0u8; 32];
    nonce.copy_from_slice(&data[1..33]);
    let (ct, tag) = data[33..].split_at(data.len() - 33 - 32);
    let (ck, cn, hk) = message_keys(conv, &nonce);
    mac(&hk, &nonce, ct).verify_slice(tag).map_err(|_| Error::BadMac)?;
    let mut pt = ct.to_vec();
    ChaCha20::new(&ck.into(), &cn.into()).apply_keystream(&mut pt);
    if pt.len() < 2 {
        return Err(Error::BadLength);
    }
    let len = u16::from_be_bytes([pt[0], pt[1]]) as usize;
    if len == 0 || pt.len() != 2 + padded_len(len as u64) as usize {
        return Err(Error::BadLength);
    }
    let out = pt[2..2 + len].to_vec();
    core::str::from_utf8(&out).map_err(|_| Error::Malformed)?;
    Ok(out)
}
