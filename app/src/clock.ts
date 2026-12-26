// Corrected clock (DESIGN §5 "Clock"): the offset of the origin's `Date` header (cache-busted HEAD), sampled at
// startup and whenever a relay refuses an own event as future-dated, stored for the service workers, always applied.
// `created_at` and every cursor cap come from it; nothing is ever derived from the opponent's timestamps.
import { kv } from './db';

let offset = 0;
export const now = () => Date.now() + offset;
export const nowS = () => Math.floor(now() / 1000);
export const clockOffset = () => offset;

export async function loadClock(): Promise<void> {
  offset = (await kv.get<number>('clock')) ?? 0;
}

let sampling: Promise<void> | null = null;

/** The header has 1 s resolution: a sample is its second + 0.5 s against the request's local midpoint. */
export function sampleClock(): Promise<void> {
  return (sampling ??= (async () => {
    try {
      const t0 = Date.now();
      const r = await fetch('/?clock=' + t0, { method: 'HEAD', cache: 'no-store' });
      const t1 = Date.now();
      const date = Date.parse(r.headers.get('Date') ?? '');
      if (!Number.isFinite(date)) return;
      // One sample is good to ±0.5 s (six on one machine spread −469…+302 ms): offsets under 2 s are noise, ignored.
      const o = Math.round(date + 500 - (t0 + t1) / 2);
      offset = Math.abs(o) < 2000 ? 0 : o;
      await kv.set('clock', offset);
    } catch { /* offline: keep the stored offset */ } finally { sampling = null; }
  })());
}
