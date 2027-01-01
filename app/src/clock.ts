// Corrected clock (DESIGN §5 "Clock"): the offset of the origin's `Date` header (cache-busted HEAD), sampled at
// startup and on every return to the app, when a relay refuses an own event as future-dated and when an event comes dated
// ahead of it (apply.ts), stored for the service workers, always applied.
// `created_at` and every cursor cap come from it; nothing is ever derived from the opponent's timestamps.
import { kv } from './db';

let offset = 0;
export const now = () => Date.now() + offset;
export const nowS = () => Math.floor(now() / 1000);
export const clockOffset = () => offset;

export async function loadClock(): Promise<void> {
  offset = (await kv.get<number>('clock')) ?? 0;
}

let sampling: Promise<boolean> | null = null;

/** The host's second fell somewhere between the request and its answer, however late that came (a slow network, the page
 *  frozen or the phone asleep meanwhile): the offset moves only as far as that says it must. Whether it moved. */
export function sampleClock(): Promise<boolean> {
  return (sampling ??= (async () => {
    try {
      const t0 = Date.now();
      const r = await fetch('/?clock=' + t0, { method: 'HEAD', cache: 'no-store' });
      const t1 = Date.now();
      const date = Date.parse(r.headers.get('Date') ?? '');
      if (!Number.isFinite(date)) return false;
      const was = offset, o = Math.min(Math.max(was, date - t1), date + 1000 - t0);
      // (Under 2 s is noise: ignored.)
      offset = Math.abs(o) < 2000 ? 0 : o;
      await kv.set('clock', offset);
      return offset !== was;
    } catch { return false; /* offline: keep the stored offset */ } finally { sampling = null; }
  })());
}
