//! RFC 4648 base64 with padding (NIP-44 payloads and the bodies inside them). Decoding is strict: padding required, no
//! whitespace, unused trailing bits must be zero — one encoding per byte string.
use crate::{Error, Result};
use alloc::vec::Vec;

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(ALPHABET[(n >> 18) as usize & 63]);
        out.push(ALPHABET[(n >> 12) as usize & 63]);
        out.push(if c.len() > 1 { ALPHABET[(n >> 6) as usize & 63] } else { b'=' });
        out.push(if c.len() > 2 { ALPHABET[n as usize & 63] } else { b'=' });
    }
    out
}

fn val(c: u8) -> Result<u32> {
    Ok(match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return Err(Error::Malformed),
    } as u32)
}

pub fn decode(s: &[u8]) -> Result<Vec<u8>> {
    if !s.len().is_multiple_of(4) {
        return Err(Error::Malformed);
    }
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let last = s.len() / 4;
    for (i, q) in s.chunks(4).enumerate() {
        let pad = if i + 1 == last { q.iter().rev().take_while(|&&c| c == b'=').count() } else { 0 };
        if pad > 2 {
            return Err(Error::Malformed);
        }
        let mut n = 0u32;
        for (j, &c) in q.iter().enumerate() {
            n <<= 6;
            if j < 4 - pad {
                n |= val(c)?;
            }
        }
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        if (pad == 1 && bytes[2] != 0) || (pad == 2 && bytes[1] != 0) {
            return Err(Error::Malformed);
        }
        out.extend_from_slice(&bytes[..3 - pad]);
    }
    Ok(out)
}
