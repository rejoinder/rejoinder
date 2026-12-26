// Byte/encoding helpers. Signing and NIP-44 live in the referee; plain hashing and KDFs use WebCrypto where they're used.
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

export const hex = (b: Uint8Array): string => { let s = ''; for (const x of b) s += HEX[x]; return s; };
export function unhex(s: string): Uint8Array {
  if (s.length % 2 || /[^0-9a-f]/.test(s)) throw new Error('bad hex');
  const b = new Uint8Array(s.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return b;
}

export const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
export const fromUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b);

export function b64(b: Uint8Array): string {
  let s = ''; for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}
export const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export const b64url = (b: Uint8Array): string => b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function unb64url(s: string): Uint8Array {
  const t = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(t), c => c.charCodeAt(0));
}

export const random = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));
export const randomHex = (n: number): string => hex(random(n));

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout')), ms);
    p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); });
  });
}

/** Byte equality. */
export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The cache no build deletes: content-addressed files (/e/, /d/), kept by the service worker (sw.ts). */
export const PINNED = 'pinned';

/** A content-addressed file under /d/ (or /e/: `dir`) — "<sha256>/<file>", the directory named by the sha256 of its
 *  bytes unpacked (DESIGN §4), the file named by the pin or its manifest — unpacked when gzipped, checked. Cache first:
 *  a service worker's own fetches skip its fetch handler. */
export async function pinned(path: string, dir: 'd' | 'e' = 'd'): Promise<Uint8Array> {
  const url = `/${dir}/${path}`;
  const res = (typeof caches !== 'undefined' && await caches.match(url, { ignoreVary: true })) || await fetch(url);
  // A host's single-page fallback answers a missing file with the app shell.
  if (!res.ok || (res.headers.get('Content-Type') ?? '').startsWith('text/html')) throw new Error(`${path}: ${res.ok ? 'missing' : res.status}`);
  let b = new Uint8Array(await res.arrayBuffer());
  // (A host that labels .gz files Content-Encoding: gzip has the browser unpack them already: gzip's magic decides.)
  if (path.endsWith('.gz') && b[0] === 0x1f && b[1] === 0x8b)
    b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  if (hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b))) !== path.slice(0, 64)) {
    // (Not kept: the next try fetches it again.)
    if (typeof caches !== 'undefined') await (await caches.open(PINNED)).delete(url).catch(() => false);
    throw new Error(`${path}: another hash`);
  }
  return b;
}
/** The path of the file a content-addressed directory's manifest names (a game's graph that isn't this build's): the
 *  one already in the offline cache (sw.ts keeps /d/ files there), else as the manifest says. */
export async function pinnedPath(hash: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('bad hash');
  if (typeof caches !== 'undefined') {
    const held = (await (await caches.open(PINNED)).keys()).map(r => new URL(r.url).pathname).find(p => p.startsWith(`/d/${hash}/`) && !p.endsWith('/manifest.json'));
    if (held) return held.slice(3);
  }
  const res = await fetch(`/d/${hash}/manifest.json`);
  const file = res.ok ? (await res.json().catch(() => null))?.file : null;
  if (typeof file !== 'string' || !/^[\w.-]+$/.test(file)) throw new Error(`${hash.slice(0, 12)}…: missing`);
  return `${hash}/${file}`;
}

/** `run` on each of `keys` (relays) at once, settled once complete answers came from 2 operators (all there are, if
 *  fewer) and a 1.5 s grace passed, or every one answered: a silent relay mustn't hold the rest for its whole timeout.
 *  The late ones' answers are left out (null). */
export async function quorum<T extends { complete: boolean }>(keys: string[], opOf: (k: string) => string, run: (k: string) => Promise<T | null>): Promise<(T | null)[]> {
  const out: (T | null)[] = keys.map(() => null);
  const need = Math.min(2, new Set(keys.map(opOf)).size);
  const ops = new Set<string>();
  await new Promise<void>(done => {
    let left = keys.length, grace: ReturnType<typeof setTimeout> | undefined;
    const end = () => { clearTimeout(grace); done(); };
    if (!left) end();
    keys.forEach((k, i) => run(k).catch(() => null).then(x => {
      out[i] = x;
      if (x?.complete) ops.add(opOf(k));
      if (ops.size >= need && !grace) grace = setTimeout(end, 1500);
      if (!--left) end();
    }));
  });
  return [...out];
}
