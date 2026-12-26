// The recovery phrase (DESIGN §7b): six words from the EFF large list (77.5 bits). Its canonical form is the seed — a
// version byte and the six 13-bit indices, 11 bytes, the passkey's user.id too — and the identity is the referee's KDF
// over the seed, so deriving it needs no word list (a passkey restores without one) and the list is fetched only to
// show or read words. Word lists are add-only: the list's order defines identities.
import * as db from './db';
import { referee } from './referee';
import { identityFromPhrase } from '../../crates/referee/js/referee.ts';
import { hex, unhex, pinned } from './util';

/** EFF's large Diceware list, words only, by content hash (data/d/<sha256>/: provenance in its manifest). */
const LIST = { path: '6d557f0693958fb5e650b68b5bee585eb82cf4da32965505c789e924743bc522/eff_large.txt.gz', size: 7776 };
export const ATTRIBUTION = 'Words from the EFF’s Diceware list (CC BY 3.0 US).';

let list: Promise<string[]> | null = null;
export function words(): Promise<string[]> {
  return (list ??= (async () => {
    const w = new TextDecoder().decode(await pinned(LIST.path)).split('\n').slice(0, -1);
    if (w.length !== LIST.size) throw new Error('the word list has another length');
    return w;
  })().catch(e => { list = null; throw e; }));
}

/** The seed of six indices: version 1, then the indices big-endian in 10 bytes (78 bits, 2 zero bits). Frozen. */
function seedOf(idx: number[]): Uint8Array {
  let big = 0n;
  for (const i of idx) big = (big << 13n) | BigInt(i);
  big <<= 2n;
  const out = new Uint8Array(11);
  out[0] = 1;
  for (let k = 10; k >= 1; k--) { out[k] = Number(big & 0xffn); big >>= 8n; }
  return out;
}

/** The six indices of a seed; null for anything that isn't one (a passkey's user.id is untrusted input). */
export function indicesOf(seed: Uint8Array): number[] | null {
  if (seed.length !== 11 || seed[0] !== 1 || seed[10] & 3) return null;
  let big = 0n;
  for (let k = 1; k <= 10; k++) big = (big << 8n) | BigInt(seed[k]);
  big >>= 2n;
  const idx: number[] = [];
  for (let n = 0; n < 6; n++) { idx.unshift(Number(big & 0x1fffn)); big >>= 13n; }
  return idx.every(i => i < LIST.size) ? idx : null;
}

/** A fresh seed: six uniformly random indices (rejection sampling over 13-bit values). No word list needed. */
export function newSeed(): Uint8Array {
  const idx: number[] = [];
  const buf = new Uint16Array(1);
  while (idx.length < 6) {
    crypto.getRandomValues(buf);
    const i = buf[0] & 0x1fff;
    if (i < LIST.size) idx.push(i);
  }
  return seedOf(idx);
}

/** A typed phrase's seed: lower-cased, whitespace collapsed; null unless six words of the list. */
export async function parsePhrase(text: string): Promise<Uint8Array | null> {
  const w = await words();
  const idx = text.trim().toLowerCase().split(/\s+/).map(x => w.indexOf(x));
  return idx.length === 6 && idx.every(i => i >= 0) ? seedOf(idx) : null;
}

/** The words of a seed. */
export async function phraseOf(seed: Uint8Array): Promise<string[]> {
  const idx = indicesOf(seed);
  if (!idx) throw new Error('not a recovery phrase');
  const w = await words();
  return idx.map(i => w[i]);
}

/** The identity of a seed: the referee's KDF over the 11 bytes (an identity-level op: frozen, the current module). */
export async function derive(seed: Uint8Array): Promise<{ sk: string; pk: string }> {
  const { sk, pk } = identityFromPhrase(await referee(), seed);
  return { sk: hex(sk), pk: hex(pk) };
}

/** This device's seed (stored with the identity). */
export const storedSeed = async () => { const s = await db.kv.get<string>('seed'); return s ? unhex(s) : null; };
