//! The protocol's hashing and derivation framing (fixed for every protocol version; DESIGN §5–§6). Every part is
//! length-prefixed (LEB128 length ‖ bytes), so no two part lists share an encoding whatever their lengths, and every
//! use has its own label.
//! - H(label, parts) = SHA-256(T ‖ T ‖ lp(p₁) ‖ lp(p₂) …), T = SHA-256("rejoinder/" ‖ label) (BIP-340-style tag).
//! - KDF(ikm, label, parts) = HKDF-SHA256(salt "rejoinder", ikm, info = lp(label) ‖ lp(p₁) ‖ …).
//! - MAC(key, parts) = HMAC-SHA256(key, lp(p₁) ‖ lp(p₂) …) (keys are already use-specific KDF outputs).
//! - PRF(key, label, parts) = the ChaCha20 keystream (zero nonce) under KDF(key, label, parts); `below(n)` takes
//!   little-endian u32s by rejection, `shuffle` is Fisher–Yates from the end.
use crate::codec::Writer;
use chacha20::ChaCha20;
use chacha20::cipher::{KeyIvInit, StreamCipher};
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

fn framed(parts: &[&[u8]]) -> Writer {
    let mut w = Writer::new();
    for p in parts {
        w.bytes(p);
    }
    w
}

pub fn h(label: &str, parts: &[&[u8]]) -> [u8; 32] {
    let mut t = Sha256::new();
    t.update(b"rejoinder/");
    t.update(label.as_bytes());
    let t = t.finalize();
    let mut s = Sha256::new();
    s.update(t);
    s.update(t);
    s.update(framed(parts).done());
    s.finalize().into()
}

pub fn kdf<const N: usize>(ikm: &[u8], label: &str, parts: &[&[u8]]) -> [u8; N] {
    let mut info = Writer::new();
    info.bytes(label.as_bytes());
    for p in parts {
        info.bytes(p);
    }
    let mut out = [0u8; N];
    // N is 32 or 64 at every call site, far below HKDF's 255·32 limit.
    let _ = Hkdf::<Sha256>::new(Some(b"rejoinder"), ikm).expand(&info.done(), &mut out);
    out
}

pub fn mac(key: &[u8; 32], parts: &[&[u8]]) -> [u8; 32] {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC takes any key length");
    m.update(&framed(parts).done());
    m.finalize().into_bytes().into()
}

/// A minimal varint as a part.
pub fn varint(v: u64) -> alloc::vec::Vec<u8> {
    let mut w = Writer::new();
    w.varint(v);
    w.done()
}

pub struct Prf(ChaCha20);

impl Prf {
    pub fn new(key: &[u8; 32], label: &str, parts: &[&[u8]]) -> Prf {
        let k: [u8; 32] = kdf(key, label, parts);
        Prf(ChaCha20::new(&k.into(), &[0u8; 12].into()))
    }

    /// Uniform in [0, n); 0 when n is 0.
    pub fn below(&mut self, n: u32) -> u32 {
        if n == 0 {
            return 0;
        }
        let zone = u32::MAX - u32::MAX % n;
        loop {
            let mut b = [0u8; 4];
            self.0.apply_keystream(&mut b);
            let v = u32::from_le_bytes(b);
            if v < zone {
                return v % n;
            }
        }
    }

    /// For i = n−1 down to 1: swap(i, below(i+1)).
    pub fn shuffle<T>(&mut self, v: &mut [T]) {
        for i in (1..v.len()).rev() {
            let j = self.below(i as u32 + 1) as usize;
            v.swap(i, j);
        }
    }
}
