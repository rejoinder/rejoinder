//! The identity and the keys derived from it (DESIGN §5 keys and friend traffic, §7b identity and self-index). Secret
//! keys are secp256k1 scalars from 64 derived bytes by wide reduction mod n, so every device of a player derives the
//! same ones.
use crate::hash::{h, kdf, mac};
use crate::{Error, Result, secp};

fn scalar(ikm: &[u8], label: &str, parts: &[&[u8]]) -> Result<[u8; 32]> {
    secp::secret_from_wide(&kdf::<64>(ikm, label, parts))
}

/// The inviter's per-game key: KDF(identity, "inviter", Offer id).
pub fn inviter(identity: &[u8; 32], offer: &[u8; 32]) -> Result<[u8; 32]> {
    scalar(identity, "inviter", &[offer])
}

/// The taker's per-game key: KDF(identity, "accept", Offer id) — fixed by identity and Offer, so all its devices sign
/// as one author and an unmodified client can't grind the deal by re-accepting (a modified one can mint identities;
/// DESIGN §6 accepts that).
pub fn taker(identity: &[u8; 32], offer: &[u8; 32]) -> Result<[u8; 32]> {
    scalar(identity, "accept", &[offer])
}

/// What an identity signs to vouch for a per-game key: role 0 inviter, 1 taker.
pub fn attest_msg(role: u8, offer: &[u8; 32], key: &[u8; 32]) -> [u8; 32] {
    h("attest", &[&[role], offer, key])
}

/// What a friendship gives this player, from the shared s = KDF(ECDH_x(identities), "friend"): the NIP-44 conversation
/// key KDF(s, "conv") both hold, and this player's own sending key KDF(identity, "friend-send", [s]) — which signs and
/// `p`-tags its friend traffic (new games, rematches), so relays never see identity keys on it (DESIGN §5). That
/// doesn't hide who plays whom from a relay: one socket per relay shared by all of a player's keys, the long-lived
/// store key and the events' expiration lifetimes let it cluster a player's traffic. Only its holder can sign with it:
/// its public key is announced once inside the encrypted event that sets up the friendship (the Accept's or the friend
/// record's app terms).
pub struct Friend {
    pub conv: [u8; 32],
    pub sk: [u8; 32],
    pub pk: [u8; 32],
}

pub fn friend(identity: &[u8; 32], friend: &[u8; 32]) -> Result<Friend> {
    let s: [u8; 32] = kdf(&secp::ecdh_x(identity, friend)?, "friend", &[]);
    let sk = scalar(identity, "friend-send", &[&s])?;
    Ok(Friend { conv: kdf(&s, "conv", &[]), sk, pk: secp::public(&sk)? })
}

/// Opaque tag MAC(KDF(identity, "self-tag"), [label, data]), the same on every device: self-index `d` tags ("game",
/// game id), the player's push topic ("topic", counter) and link topic ("link", counter) — the counter rotates them.
pub fn self_tag(identity: &[u8; 32], label: &[u8], data: &[u8]) -> [u8; 32] {
    mac(&kdf(identity, "self-tag", &[]), &[label, data])
}

/// NIP-44 conversation key for records encrypted to oneself (the self-index, the backup).
pub fn self_key(identity: &[u8; 32]) -> [u8; 32] {
    kdf(identity, "self", &[])
}

/// The key that signs the self-index records, so relays can't tie an identity's update times to its games.
pub fn store(identity: &[u8; 32]) -> Result<[u8; 32]> {
    scalar(identity, "store", &[])
}

/// The seed encoding's version (the first byte of a phrase's seed and of a passkey's user.id).
pub const SEED_VERSION: u8 = 1;

/// The identity key from the recovery phrase's (or the passkey's) canonical seed (DESIGN §7b): SEED_VERSION ‖ the six
/// 13-bit word indices big-endian in 78 bits ‖ 2 zero bits (11 bytes, the passkey's user.id) through KDF64(seed,
/// "identity"), wide-reduced. No word list is needed: the app maps words to indices. UnknownVersion for another
/// version's seed; Malformed for any other length or a padding bit set (one seed per phrase).
pub fn identity_from_seed(seed: &[u8]) -> Result<[u8; 32]> {
    match seed {
        [SEED_VERSION, .., last] if seed.len() == 11 && last & 3 == 0 => scalar(seed, "identity", &[]),
        [v, ..] if seed.len() == 11 && *v != SEED_VERSION => Err(Error::UnknownVersion),
        _ => Err(Error::Malformed),
    }
}
