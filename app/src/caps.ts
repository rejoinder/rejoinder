// Our own requests per destination (DESIGN §5: a looping client of ours is the realistic way to exhaust a free quota —
// ntfy's defaults allow 250 messages a day per IP, as ntfy.sh does; relays rate-limit and ban). A count per hour and per day in kv, shared by
// pages and workers, counting only requests that got an answer; a request over the cap, or while offline, is skipped
// and logged (the caller retries on a later run).
import * as db from './db';
import { PUSH } from './config';
import { offline } from './util';

const CAPS = {
  // Pushes, one a move, and scheduled messages (timers), four a round, per host: ntfy's default is 250 a day per IP. The
  // Worker has room for more (WORKER): a move over the cap reaches only an app that's open, without its reminder either.
  push: { h: 40, d: 200 },
  sched: { h: 40, d: 200 },
  register: { h: 12, d: 60 },    // registrations that change something, per ntfy host
  renew: { h: 4, d: 24 },        // unchanged renewals on open (≥20 min apart): never starve the changes
  relay: { h: 300, d: 2000 },    // publishes per relay
  mail: { h: 60, d: 700 },       // mailbox reads at the Worker (opens, resumes & visible pages past 5 min / 2.5 min without relays, push gaps)
};
const WORKER = { h: 160, d: 800 };
export type Cap = keyof typeof CAPS;

const host = (u: string) => { try { return new URL(u.replace(/^ws/, 'http')).host; } catch { return u; } };

/** Whether a request to `dest` may go now: never while offline (it would only fail), never over the caps. Count it
 *  with `spent` once it got an HTTP answer — a request that never reached anyone costs nothing. */
export async function allow(kind: Cap, dest: string): Promise<boolean> {
  if (offline()) return false;
  const t = Date.now(), h = Math.floor(t / 3600e3), d = Math.floor(t / 864e5);
  const c = PUSH.worker && dest === PUSH.base && (kind === 'push' || kind === 'sched') ? WORKER : CAPS[kind];
  const v = await db.kv.get<{ h: number; nh: number; d: number; nd: number }>(`cap:${kind}:${host(dest)}`);
  const ok = (v?.h === h ? v.nh : 0) < c.h && (v?.d === d ? v.nd : 0) < c.d;
  if (!ok) db.log({ ev: 'cap', kind, msg: `own cap (${c.h}/h, ${c.d}/day) reached for ${host(dest)}` });
  return ok;
}

export async function spent(kind: Cap, dest: string): Promise<void> {
  const t = Date.now(), h = Math.floor(t / 3600e3), d = Math.floor(t / 864e5);
  await db.kv.update<{ h: number; nh: number; d: number; nd: number }>(`cap:${kind}:${host(dest)}`, v =>
    ({ h, nh: (v?.h === h ? v.nh : 0) + 1, d, nd: (v?.d === d ? v.nd : 0) + 1 }));
}

