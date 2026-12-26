//! secp256k1: BIP-340 Schnorr (Nostr events, identity attestations) and x-only ECDH (NIP-44, the deal).
use crate::{Error, Result};
use k256::elliptic_curve::ops::Reduce;
use k256::elliptic_curve::point::{AffineCoordinates, DecompactPoint};
use k256::schnorr::{Signature, SigningKey, VerifyingKey};
use k256::{AffinePoint, FieldBytes, NonZeroScalar, ProjectivePoint, Scalar, WideBytes};

pub fn signing_key(sk: &[u8; 32]) -> Result<SigningKey> {
    SigningKey::from_bytes(&FieldBytes::from(*sk)).map_err(|_| Error::BadKey)
}

/// x-only public key of a secret key.
pub fn public(sk: &[u8; 32]) -> Result<[u8; 32]> {
    Ok(signing_key(sk)?.verifying_key().to_bytes().into())
}

/// A secret key from 64 uniform bytes (wide reduction mod n; the result is zero with negligible probability).
pub fn secret_from_wide(wide: &[u8; 64]) -> Result<[u8; 32]> {
    let s = <Scalar as Reduce<WideBytes>>::reduce(&WideBytes::from(*wide));
    let nz = Option::<NonZeroScalar>::from(NonZeroScalar::new(s)).ok_or(Error::BadKey)?;
    Ok(nz.to_bytes().into())
}

/// BIP-340 signature. `aux` is the spec's auxiliary randomness: zeros for game events and attestations (so they
/// are deterministic), host randomness for the app's own events.
pub fn sign(sk: &[u8; 32], msg: &[u8], aux: &[u8; 32]) -> Result<[u8; 64]> {
    sign_with(&signing_key(sk)?, msg, aux)
}

/// The same with a key already built (building one computes its public key).
pub fn sign_with(key: &SigningKey, msg: &[u8], aux: &[u8; 32]) -> Result<[u8; 64]> {
    Ok(key.sign_raw(msg, aux).map_err(|_| Error::BadKey)?.to_bytes())
}

pub fn verify(pk: &[u8; 32], msg: &[u8], sig: &[u8; 64]) -> Result<()> {
    let vk = VerifyingKey::from_bytes(&FieldBytes::from(*pk)).map_err(|_| Error::BadKey)?;
    let sig = Signature::from_bytes(sig).map_err(|_| Error::BadSignature)?;
    vk.verify_raw(msg, &sig).map_err(|_| Error::BadSignature)
}

/// Unhashed x coordinate of sk·lift_x(pk) (NIP-44 `secp256k1_ecdh`; the parity of the lift doesn't change x).
pub fn ecdh_x(sk: &[u8; 32], pk: &[u8; 32]) -> Result<[u8; 32]> {
    let k = Option::<NonZeroScalar>::from(NonZeroScalar::from_repr(FieldBytes::from(*sk))).ok_or(Error::BadKey)?;
    let p = Option::<AffinePoint>::from(AffinePoint::decompact(&FieldBytes::from(*pk))).ok_or(Error::BadKey)?;
    let shared = (ProjectivePoint::from(p) * k.as_ref()).to_affine();
    Ok(shared.x().into())
}

/// Whether 32 bytes are the x coordinate of a secp256k1 point (an x-only public key).
pub fn valid_xonly(pk: &[u8; 32]) -> bool {
    Option::<AffinePoint>::from(AffinePoint::decompact(&FieldBytes::from(*pk))).is_some()
}
