// Passkeys (DESIGN §7b, P0b — Android, desktop and iOS Safari; installed iOS apps after the probe): the phrase's seed
// (phrase.ts, 11 bytes) as the passkey's user.id, so "Continue with passkey" brings the player back wherever the passkey
// syncs (or by a phone's hybrid QR sign-in). No PRF.
import * as db from './db';
import { indicesOf } from './phrase';
import { hex } from './util';

/** `seed`: the hex seed the passkey holds (the state counts only while it is this device's player). */
export interface PasskeyState { at: number; backedUp?: boolean; seed?: string }

const challenge = () => crypto.getRandomValues(new Uint8Array(32));
/** Authenticator data flags: BE (backup eligible) 0x08, BS (backed up) 0x10. */
const flags = (ad?: ArrayBuffer | null) => ad && ad.byteLength > 32 ? new Uint8Array(ad)[32] : 0;

/** Saves the player to a new passkey. `name`: the player's name and a short key fingerprint (never phrase words). */
export async function savePasskey(seed: Uint8Array, displayName: string, fingerprint: string): Promise<PasskeyState> {
  const cred = await navigator.credentials.create({ publicKey: {
    rp: { name: 'Rejoinder' },
    user: { id: seed as BufferSource, name: `${displayName} · ${fingerprint}`, displayName },
    challenge: challenge(),
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
  } }) as PublicKeyCredential | null;
  if (!cred) throw new Error('no passkey made');
  const r = cred.response as AuthenticatorAttestationResponse;
  // "Backed up" only on the BS flag: otherwise the passkey lives on this device alone, and the phrase still matters.
  const st: PasskeyState = { at: Date.now(), backedUp: !!(flags(r.getAuthenticatorData?.()) & 0x10), seed: hex(seed) };
  await db.kv.set('passkey', st);
  return st;
}

/** The seed in a passkey the player picks (this device's, a synced one, or a phone's by QR). */
export async function seedFromPasskey(): Promise<Uint8Array> {
  const cred = await navigator.credentials.get({ publicKey: { challenge: challenge(), userVerification: 'required' } }) as PublicKeyCredential | null;
  const h = (cred?.response as AuthenticatorAssertionResponse | undefined)?.userHandle;
  const seed = h && new Uint8Array(h);
  if (!seed || !indicesOf(seed)) throw new Error('That passkey isn’t a Rejoinder player.');
  return seed;
}

/** Conditional mediation (DESIGN §7b: the Accept screen's name field offers this site's passkeys in its autofill, so a
 *  returning player restores in one tap before accepting): resolves with the seed when one is picked, null when the
 *  browser can't, when aborted, or for a passkey that isn't a player. */
export async function seedFromAutofill(signal: AbortSignal): Promise<Uint8Array | null> {
  const PKC = globalThis.PublicKeyCredential as (typeof PublicKeyCredential & { isConditionalMediationAvailable?: () => Promise<boolean> }) | undefined;
  if (!PKC?.isConditionalMediationAvailable || !await PKC.isConditionalMediationAvailable().catch(() => false)) return null;
  try {
    const cred = await navigator.credentials.get({ mediation: 'conditional', signal, publicKey: { challenge: challenge(), userVerification: 'required' } } as CredentialRequestOptions) as PublicKeyCredential | null;
    const h = (cred?.response as AuthenticatorAssertionResponse | undefined)?.userHandle;
    const seed = h && new Uint8Array(h);
    return seed && indicesOf(seed) ? seed : null;
  } catch { return null; }
}

/** The saved passkey's state while it holds this device's player (after switching player it doesn't). */
export const passkeyState = async () => {
  const st = await db.kv.get<PasskeyState>('passkey');
  const cur = await db.kv.get<string>('seed');
  return st && st.seed && st.seed === cur ? st : undefined;
};
