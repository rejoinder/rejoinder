// Deployment endpoints. Dev overrides come from scripts/dev.sh through VITE_* variables.
import curated from './relays.json';

/** The push service's ntfy-API base and VAPID public key; `worker`: it is the official Worker (DESIGN §4), which also
 *  keeps a mailbox of each player's chain events, short-link records and Forget me — a static fork's ntfy has none. */
export interface NtfyInstance { base: string; vapid: string; worker: boolean }
/** A relay, its operator and its software (NIP-11, `just relays`): the publish success rule counts operators and
 *  implementations, not relays (DESIGN §5). */
export interface RelayRef { url: string; op: string; sw?: string }

// VAPID key read from the server's /config.js on 2026-10-24 (PROBES.md). Recheck: when a registration fails with a key
// mismatch, or 2027-04-24. ntfy sends every web push with `Urgency: high` (server/server_webpush.go on main, read
// 2026-10-25), which Android needs for prompt delivery in Doze (PROBES.md 2026-10-25); recheck when the instance
// updates past a release that changes it.
const PROD_PUSH: NtfyInstance = { base: 'https://push.tchncs.de', vapid: 'BG57lQK1b9njY1daU5HgIZ3l9VoMIeVw0nfQi1lrqcq0hjTbAUBtpm-2_bUHPnlZjrAuHbQrZ2y9cvuT2AleM7U', worker: false };

const env = import.meta.env as Record<string, string | undefined>;

/** P0a (DESIGN §14): a solo build — bot games only, no identity, no push registration, no relay sockets
 *  (`VITE_NETWORK=0 just build`). */
export const NETWORK = env.VITE_NETWORK !== '0';

/** The official origin, once decided (DESIGN §4; VITE_OFFICIAL_HOST at build): the only place the restore screen tells
 *  players to enter their phrase (a cloned site would show its own host). No default: an unclaimed name would hand a
 *  squatter the app's own trust instruction. After a takedown, moving is a posted instruction. */
export const OFFICIAL_HOST = (env.VITE_OFFICIAL_HOST as string | undefined) || undefined;

/** What a problem report names: this build (vite's build time) and its referee (its lexicon: rules.ts LEXICON). */
export const BUILD = { version: env.VITE_BUILD ?? 'dev', referee: env.VITE_REFEREE ?? '' };

/** The build's curated list (`just relays`; dev: "url|operator|software,…"). Every client publishes to and reads from the
 *  game's list plus this one. */
export const BUILD_RELAYS: RelayRef[] = env.VITE_RELAYS
  ? env.VITE_RELAYS.split(',').map(s => { const [url, op, sw] = s.split('|'); return { url, op: op || url, sw: sw || undefined }; })
  : curated.relays;
/** The curated lists before this one, by hash (/d/ keeps every list): earlier builds' self-index records are there. */
export const PAST_LISTS: string[] = env.VITE_RELAYS ? [] : ['24d21ccc9b92f2fa35b08f889d381248cfeebc7745d92b610eb91ea8f5abce51'];

/** The game kind (regular, `p`-routed, NIP-44 content; accepted with fresh keys by the probed relays). */
/** "Report a problem" (DESIGN §7c): the public key reports are encrypted to (its secret lives outside the repo). */
export const REPORT_KEY = '273d883a4d969860e2230a38ce3225e72df62a5e0f392b8bb79994b808df487e';
export const KIND = 4242;
/** The self-index's kind (addressable, NIP-01: the latest write per author and `d` tag; selfindex.ts). */
export const SELF_KIND = 34242;

/** One push registration per device (DESIGN §5 Registrations): the official build at its Worker (VITE_NTFY
 *  "https://push.rejoinder.0bit.dev|<vapid>|worker"); a static fork at push.tchncs.de (pluggable; not ntfy.sh: 250
 *  messages a day per IP and the endpoint cap), its scheduled delivery capped at 3 days (PROBES.md) — at the app's scope
 *  "/", with the player topic, and the link topic beside it while an invite is open. Dev: "base|vapid[|worker]" from
 *  scripts/dev.sh. */
export const PUSH: NtfyInstance = env.VITE_NTFY ? (([base, vapid, w]) => ({ base, vapid, worker: w === 'worker' }))(env.VITE_NTFY.split('|')) : PROD_PUSH;

/** A push endpoint as players advertise it: [ntfy-API base URL, topic] (DESIGN §5: in Accepts, acks, friend records;
 *  senders use the recipient's list in order, the next only on error). */
export type Ep = [string, string];
/** Where Offers' link topics live: the one registration's service. */
export const LINK_URL = PUSH.base;
/** The longest delay a scheduled message may take: ntfy's 3 days; the Worker's alarms, 15 — 3 h for a backstop, a
 *  message that isn't a timer slot (worker/src/index.ts MAX_DELAY, MAX_BACKSTOP_DELAY). */
export const MAX_DELAY = 3 * 864e5;
export const WORKER_MAX_DELAY = 15 * 864e5;
export const WORKER_MAX_BACKSTOP = 3 * 3600e3;

/** Per-move limit and a bank spent only beyond it, never refilled (DESIGN §7). */
export interface Tc { limit: number; bank: number }
const H = 3600e3, D = 864e5;
/** Correspondence paces (DESIGN §7): "3 days per move" (default) and "1 day" on the invite, the rest under "more";
 *  correspondence limits carry the 7-day bank; limits under ~12 h a bank absorbing one missed notification (deep Doze
 *  holds pushes up to ~6 h), "for when you're both around". Dev builds read an override from kv `dev:tc`. */
export const PACES: { label: string; tc: Tc; more?: boolean; together?: boolean }[] = [
  { label: '3 days per move', tc: { limit: 3 * D, bank: 7 * D } },
  { label: '1 day per move', tc: { limit: D, bank: 7 * D } },
  { label: '1 hour per move', tc: { limit: H, bank: 8 * H }, more: true, together: true },
  { label: '4 hours per move', tc: { limit: 4 * H, bank: 8 * H }, more: true, together: true },
  { label: '12 hours per move', tc: { limit: 12 * H, bank: 7 * D }, more: true },
  { label: '2 days per move', tc: { limit: 2 * D, bank: 7 * D }, more: true },
  { label: '7 days per move', tc: { limit: 7 * D, bank: 7 * D }, more: true },
];
export const TC = PACES[0].tc;

/** Notifications are silent between these local hours unless the player turns quiet hours off (DESIGN §5: their night). */
export const QUIET_HOURS: [number, number] = [22, 8];

export const MOBILE = (ua: string) => /Android|iPhone|iPad|iPod|Mobile/.test(ua);

/** Known in-app browsers (DESIGN §6: Android WebViews, Facebook, Instagram, the Google app; SFSafariViewController isn't
 *  detectable): their storage is their own, so no identity is made there and the invite page sends the player out. */
export const IN_APP = (ua: string) => /FBAN|FBAV|Instagram|GSA\/|Line\/|Snapchat|MicroMessenger|; wv\)/.test(ua);

/** Firefox for Android gets no push from ntfy: it pads every web push to 4 KB, Mozilla answers 413 and ntfy deletes the
 *  subscription (PROBES.md 2026-10-25). A static fork advertises no endpoint there and tells the player; the Worker's
 *  pushes stay within Mozilla's 3,015 bytes (DESIGN §4), so the official build pushes to it as to any. */
export const noPushHere = (ua: string) => !PUSH.worker && /Android.*Firefox\//.test(ua);
