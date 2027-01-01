// A resource re-read whenever any context says IndexedDB changed (bus.ts): what every screen shows of it.
import { createResource, onCleanup } from 'solid-js';
import * as db from '../db';
import { on } from '../bus';

export interface Live<T> { (): T | undefined; readonly error: any; readonly loading: boolean; /** Read again now, not after the pause. */ refresh(): unknown }

/** `game`: re-read only for what concerns it, and at once (an arriving move mustn't wait). A re-read that fails keeps
 *  what's shown. A first read that fails reads as undefined, `.error` saying why: a Solid resource in error throws when
 *  read, which aborts the update under way and freezes whatever else was in it (one failed chat read stopped the whole
 *  board). */
export function live<T>(fetcher: () => Promise<T>, game?: string): Live<T> {
  let read = false;
  const [r, { refetch }] = createResource<T, unknown>(async (_: unknown, { value }: { value?: T }) => {
    try { const v = await fetcher(); read = true; return v; }
    catch (e) { if (!read) throw e; db.log({ game, ev: 'error', msg: 'refresh: ' + String(e).slice(0, 120) }); return value as T; }
  });
  // (Coalesced: a catch-up says "changed" once per event applied. A game's own screen is re-read at most every 150 ms; the
  // rest once a burst pauses for 150 ms, or every 500 ms of a long one, so what lasts a moment — a move sending, a
  // registration starting — doesn't flash. performance.now(): a wall clock set back would hold the next read that long.)
  let soon: ReturnType<typeof setTimeout> | undefined, first = 0, last = 0;
  const refresh = () => { clearTimeout(soon); first = 0; last = performance.now(); return refetch(); };
  const off = on(m => {
    if (m.t !== 'changed' || (game && m.game && m.game !== game)) return;
    const t = performance.now();
    first ||= t;
    clearTimeout(soon);
    soon = setTimeout(refresh, Math.max(0, (game ? last + 150 : Math.min(t + 150, first + 500)) - t));
  });
  // BroadcastChannel says what changed; the slow poll only catches a missed message.
  const poll = setInterval(refetch, 30000);
  onCleanup(() => { off(); clearInterval(poll); clearTimeout(soon); });
  return Object.defineProperties(() => r.error ? undefined : r(), {
    error: { get: () => r.error }, loading: { get: () => r.loading }, refresh: { value: refresh },
  }) as Live<T>;
}
