// The only door to crypto that isn't WebCrypto: BIP-340 and NIP-44 run in the referee wasm (DESIGN §4), loaded through
// its loader (crates/referee/js) the same way in pages and the service worker; games run on its game ops (apply.ts).
import * as R from '../../crates/referee/js/referee.ts';
import PROTOCOLS from './protocols.json';
import { random, hex, unhex, b64, unb64url } from './util';
import { REPORT_KEY } from './config';

/** The current referee build (`/e/<sha256>/referee.wasm`), set at build time (scripts/dev.sh, scripts/build.sh). Games
 *  run on their own protocol version's module, by content hash (DESIGN §4): modules are loaded and kept by hash. */
const URL_ = import.meta.env.VITE_REFEREE as string;
export const CURRENT = /\/(?:e|d)\/([0-9a-f]{64})\//.exec(URL_ ?? '')?.[1] ?? '';

const mods = new Map<string, Promise<R.Referee>>();

/** The referee module `hash` (default: this build's), checked against its hash by the loader. */
export function referee(hash = CURRENT): Promise<R.Referee> {
  let m = mods.get(hash);
  if (!m) {
    m = load(hash);
    m.catch(() => mods.delete(hash));
    mods.set(hash, m);
  }
  return m;
}

async function load(hash: string): Promise<R.Referee> {
  if (!hash) throw new Error('no referee build configured');
  const url = hash === CURRENT ? URL_ : `/e/${hash}/referee.wasm`;
  // Cache Storage first (a service worker's own fetches skip its fetch handler; a push in Doze may get no network).
  const res = (typeof caches !== 'undefined' && await caches.match(url, { ignoreVary: true })) || await fetch(url);
  if (!res.ok) throw new Error('referee fetch ' + res.status);
  return R.Referee.fromBytes(await res.arrayBuffer(), hash);
}

/** The module of a game's protocol version (DESIGN §4): pinned versions by the manifest every build ships
 *  (protocols.json, append-only, scripts/protocols.mjs), this build's own for its version. Identity-level ops always
 *  run on the current module (`referee()`). */
export async function refereeFor(version: number): Promise<R.Referee> {
  const pinned = (PROTOCOLS as Record<string, string>)[String(version)];
  if (pinned) return referee(pinned);
  const cur = await referee();
  if (R.info(cur).version === version) return cur;
  throw new Error(`no referee module for protocol version ${version}`);
}

export type NostrEvent = R.NostrEvent;
export type Unsigned = R.Unsigned;

export const publicKey = (r: R.Referee, sk: Uint8Array) => R.publicKey(r, sk);
export const encrypt = (r: R.Referee, key: Uint8Array, text: string) => R.nip44Encrypt(r, key, random(32), text);
export const decrypt = (r: R.Referee, key: Uint8Array, payload: string) => R.nip44Decrypt(r, key, payload);
export const sign = (r: R.Referee, sk: Uint8Array, e: Unsigned) => R.nostrSign(r, sk, random(32), e);
/** "Report a problem" (DESIGN §7c): a report gzipped and NIP-44-encrypted to the report key (config.ts) under a one-time
 *  key, in parts (NIP-44 takes at most 64 KiB a message) — one text to paste anywhere, readable only with the secret
 *  (research/tools/report). */
export async function sealReport(json: string): Promise<string> {
  const r = await referee(), sk = random(32);
  const key = R.conversationKey(r, sk, unhex(REPORT_KEY));
  const gz = new Uint8Array(await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const parts = b64(gz).match(/.{1,60000}/gs) ?? [''];
  return `rejoinder-report 1 ${hex(R.publicKey(r, sk))}\n${parts.map(p => encrypt(r, key, p)).join('\n')}`;
}
export const selfTag = (r: R.Referee, identity: Uint8Array, label: string, data: Uint8Array) => R.selfTag(r, identity, label, data);
/** A short invite link's k, and its record's tag and key (DESIGN §5; identity-level ops: the current module). */
export const linkId = (r: R.Referee, offer: Uint8Array) => R.linkId(r, offer);
/** An invite's link id (hex), from its fragment ("#j=" and the short k, or the Offer's bytes) — the same on both sides:
 *  crossing rematch invites keep the lower one. */
export async function linkKey(fragment: string): Promise<string | null> {
  let b: Uint8Array;
  try { b = unb64url(fragment.replace(/^#?j=/, '')); } catch { return null; }
  if (b.length === 16) return hex(b);
  try { return hex(linkId(await referee(), b)); } catch { return null; }
}
export const linkKeys = (r: R.Referee, k: Uint8Array) => R.linkKeys(r, k);
/** False for anything that isn't a correctly signed event, including malformed relay JSON. */
export const verify = (r: R.Referee, e: NostrEvent) => R.nostrVerify(r, e);
