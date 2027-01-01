// Networked games on the referee (DESIGN §4–§7b). A game's state is the referee's opaque blob, changed only by the
// module of its protocol version (apply.ts, games.ts); this file holds the app's records around it — what lists,
// notifications, timers and the service worker read without opening the state, refreshed from the view after every
// change — the app terms and ack payloads the referee signs but never reads (each behind a version byte, DESIGN §4), and
// the checks on relays and endpoints that peers name.
import type { Terminal, View } from '../../crates/referee/js/referee.ts';
import type { RelayRef, Ep, Tc } from './config';
import type { Park } from './timers';
import { hex, unb64url, utf8, fromUtf8 } from './util';
import type { Named } from './engineWorker';
import { evenLuck } from './rules';
import { now } from './clock';

export type { RelayRef, Ep, Tc };

/** How an event reached this device: a live socket, a catch-up query, the worker's background run, a push, ntfy's
 *  cache, a share link. */
export type Path = 'live' | 'catchup' | 'bg' | 'push' | 'cache' | 'link';
export const PATHS: Path[] = ['live', 'catchup', 'bg', 'push', 'cache', 'link'];

export interface Game {
  id: string;                 // the referee's game id (hex)
  kind: 'friend' | 'soak';      // a friend game | the soak's delivery test (crates/soak)
  offer: string;              // Offer id (hex)
  host: boolean;              // seat 0: the inviter
  me: string;                 // my per-game key (hex): an own event of another device is p-tagged to `opp`
  opp: string;                // hers: her events are authored by it
  version: number;            // protocol version — the module that runs it (DESIGN §4)
  lexicon: string;            // its word list's hash (hex): loaded into the referee to check words
  state: Uint8Array;          // the referee's state
  myName: string;
  oppName: string;            // as the opponent named themselves (shown in the app, never in notifications)
  oppIdentity?: string;       // their identity key (hex): one head-to-head across games, whichever seat each had
  /** My own name for the opponent (DESIGN §5: notifications use it, never the peer's typed name). */
  nick?: string;
  relays: RelayRef[];         // the game's relay list (the Offer's terms)
  myTopic: string;
  oppEps?: Ep[];              // where I push to her, in order (her Accept's terms, then her acks')
  oppEpsAt: number;           // created_at of the event that named them
  oppIos?: boolean;           // she plays from a standalone iOS install: text-only nudges, one push per event
  oppFcm?: boolean;           // her push service is Chrome's: only then the +2 h backstop
  oppNoPush?: boolean;        // her endpoint is the Worker's mailbox only (her latest word): share move by default, no timers parked there
  // From the view (fromView), after every change:
  seq: number;                // the next chain seq
  head: string;               // the head event's id (hex)
  headAt: number;             // its created_at (unix s)
  turn: 'me' | 'opp' | 'none';
  deadline: number;           // the mover's, as this device sees it (ms; 0: none — DESIGN §7)
  flags: number;              // the view's (referee.ts Flag)
  scores: [number, number];   // mine, hers
  banks: [number, number];    // time banks left, mine, hers (ms)
  terminal?: Terminal;        // the end (also a provisional claim: Flag.provisional)
  acked?: number | null;      // her stated receipt of my last move, while she is to move (the delivered tick)
  /** Inviter side: this device showed the game (its rack): the same friend's other Accept is set aside then (DESIGN §6:
   *  the choice comes before the rack shows; device-local, so only same-name twins go by it). */
  shown?: boolean;
  lastMine?: 'join' | 'move'; // my latest chain event: an own move, else (the taker) my Accept
  inviterMoved?: boolean;     // the inviter's first Turn is on the chain (no decline or withdrawal after it)
  starts?: [number, number];  // each seat's start in points (the second player's, a head start)
  /** created_at of my last move she answered (unix s): catch-up starts an hour before it (sync.ts). */
  anchorAt: number;
  tc?: Tc;
  handicap?: number;          // half-points to the taker at the end (negative: to the inviter)
  even?: boolean;             // even luck (DESIGN §6b: the ruleset's draw rule)
  /** The accounting the Offer names (DESIGN §6b: its module and leave table by hash, hex) — its steering, luck and
   *  CHECK; none: its luck isn't shown. */
  acc?: Named;
  /** Its even-luck choices re-checked once it ended (the accounting's CHECK, DESIGN §6): how many, her choices of 1
   *  where the steering says 0 (only a modified client makes one: Report a problem is offered), and the summed gain of
   *  her 0s where it says 1 (millipoints; an honest plain draw's goes either way: the debug view's and the report's). */
  check?: { checked: number; ones: number; zeroGain: number };
  /** Each side's draw luck in points, mine and hers, computed once the game was over (DESIGN §6b: kept, never redone). */
  luck?: { me: number; opp: number };
  /** Inviter side: the Accept's ordering key (max(its created_at, the Offer's created), id): max takers keeps the earliest. */
  acceptKey?: [number, string];
  created: number;            // ms
  updated: number;
  /** When this device first held the game decided (ms; apply.ts keep): its chat closes a week after. */
  endedAt?: number;
  /** Turned away beyond the invite's max takers, or for another Accept of the taker's (terminal 4/5: no result). */
  declined?: boolean;
  refused?: number;           // events the referee still refused after a re-sync (shown as "refused — Report a problem")
  /** Those events' ids: later copies are skipped. */
  refusedIds?: string[];
  /** An event was refused (Apply 8/9): the game is re-synced (every event, one Rebuild) before it is shown refused. */
  resync?: boolean;
  /** DESIGN §7b: an own move of this device left the chain for another device's (a notice until I move again). */
  rolledBack?: { at: number; seq: number };
  /** DESIGN §6b: a move confirmed here as the app closed, left unsigned, wasn't sent — the game had moved on before a
   *  later open could (intent.ts); `seq` the place it would have taken (a notice until I move again). */
  unsent?: { at: number; seq: number };
  /** My preferred rack order, as tile codes (kept across moves and reloads, as a bot game's). */
  order?: number[];
  /** Tiles drafted on the board as [cell, boardCode] pairs (kept across closes and reloads until played or recalled). */
  draft?: [number, number][];
  /** The game's start for fetching every event of it (unix s: its Offer's signing time — `created` is when this device
   *  took it up, for an inviter possibly days after the Accept). */
  start?: number;
  /** Who brought the end (or claim) as it stands — this player (any of my devices) or her; unknown from a batch. */
  endBy?: 'me' | 'her';
  /** "Forget me": my events in this game were asked deleted (a relay took the requests). */
  evDeleted?: boolean;
  /** A move this device made offline wasn't sent: my other device's at that seq reached the relays first (apply.ts). It
   *  stays my head here until she answers one: no backstop, share link, nudge or delivery line for it. */
  withheld?: { id: string; at: number; seq: number };
  /** Events that waited for one they build on (Apply 11) or were dated ahead (14): applied again after a catch-up. */
  pending?: string[];
  /** Her ack of one of my events arrived: she has my endpoints (my acks name them), so her pushes no longer need the
   *  invite's link topic. */
  oppHeard?: boolean;
  /** Her rematch invite (a note: the invite's fragment), offered on the finished game. */
  rematch?: string;
  /** When her rematch note was signed (ms): her invite lives 7 days from then (model.ts rematchLive). */
  rematchAt?: number;
  /** Her promise (a note): no claim from her app before this (ms; DESIGN §7 "giving time"). */
  given?: number;
  /** The self-index (selfindex.ts): when this game's record was last written (or imported), whether it was over then,
   *  and whether it outgrew what one record holds (never written). */
  ixAt?: number;
  ixOver?: boolean;
  ixHad?: boolean;            // written over and HAD (she has my moves: a restore knows Forget me may delete them)
  ixBig?: boolean;
  ixList?: string;            // the relay list it was written on (a new list makes it due)
  /** Soak games: created_at of her newest note answered (catch-up starts an hour before it: notes aren't moves). */
  noteAt?: number;
  reminded?: number;
  parks?: { me?: Park; opp?: Park };
  /** "Give 3 more days": no claim offered or made until then; she is told (a note: DESIGN §7). */
  snoozed?: number;
  /** When her latest move reached this device (my re-park of her message waits ≥5 s after it). */
  arrivedAt?: number;
}

export interface Offer {
  id: string;                 // Offer id (hex)
  kind: 'friend' | 'soak';
  me: string;                 // the inviter key (hex): Accepts are p-tagged to it
  version: number;
  state: Uint8Array;          // the referee's Offer state (takes any number of Accepts)
  offer: Uint8Array;          // the Offer's bytes (the link's)
  ruleset: Uint8Array;
  myName: string;
  link?: Ep;                  // where the taker's first push goes (my link topic)
  relays: RelayRef[];
  tc: Tc;
  max?: number;               // max takers (1: "invite a friend")
  handicap?: { pts: number; to: 'inviter' | 'taker' };
  /** Taker events that came before their Accept (Apply 11 at the Offer state): applied once it has. */
  pending?: string[];
  /** My own name for whom it's for (DESIGN §5: notifications use it; never sent). */
  nick?: string;
  short?: string;             // the short link's k (base64url) once its record is on relays
  shortWorker?: boolean;      // the Worker holds its record too (create-only: not posted again)
  ixAt?: number;              // its self-index record written (or it came from one)
  imported?: boolean;         // held from my other device's record (no short link republished from here)
  sentIn?: string;            // a rematch: sent as a note in this game
  rematchIn?: string;         // a rematch: to be sent as a note in this game once its short link is up (games.ts noteRematch)
  /** A rematch invite of mine crossed by hers, which was taken: no longer offered, shortened or listened on. */
  superseded?: boolean;
  shortAt?: number;
  created: number;
  expires: number;            // ms
}

/** The view's fields the app keeps beside the state (lists, notifications, timers). */
export function fromView(v: View): Pick<Game, 'seq' | 'head' | 'headAt' | 'turn' | 'deadline' | 'flags' | 'scores' | 'banks' | 'terminal' | 'acked' | 'declined' | 'anchorAt' | 'lastMine' | 'inviterMoved' | 'oppIdentity' | 'starts'> {
  const t = v.terminal ?? undefined;
  const over = !!t && !t.provisional;
  let anchorAt = v.created;
  for (let i = 0; i < v.moves.length - 1; i++) if (v.moves[i].seat === v.me && v.moves.slice(i + 1).some(m => m.seat !== v.me)) anchorAt = v.moves[i].createdAt;
  return {
    seq: v.seq, head: hex(v.head), headAt: v.headTime, turn: over ? 'none' : v.toMove === v.me ? 'me' : 'opp',
    deadline: v.deadline, flags: v.flags, scores: [v.scores[v.me], v.scores[1 - v.me]], banks: [v.banks[v.me], v.banks[1 - v.me]], terminal: t, acked: v.acked,
    declined: !!t && (t.end === 4 || t.end === 5), anchorAt,
    lastMine: v.moves.some(m => m.seat === v.me) ? 'move' : v.me === 1 ? 'join' : undefined,
    inviterMoved: v.moves.some(m => m.seat === 0),
    oppIdentity: hex(v.identities[1 - v.me]),
    // Each seat's start in points: the second player's komi, any head start (DESIGN §2, §6b).
    starts: [0, 1].map(s => ((s !== v.starter ? v.komi : 0) + (v.handicap > 0 && s === 1 ? v.handicap : v.handicap < 0 && s === 0 ? -v.handicap : 0)) / 2) as [number, number],
  };
}

/** A game record from the referee's view of a state — one constructor for the taker's Accept, the inviter's applied
 *  Accept and a self-index import: names from both seats' terms (peer input, cleaned), the soak flag from the Offer's. */
export function gameFrom(v: View, state: Uint8Array, o: { relays: RelayRef[]; myTopic: string; created: number; myName?: string; oppEps?: Ep[]; oppEpsAt?: number; oppIos?: boolean; oppFcm?: boolean; oppNoPush?: boolean }): Game {
  const offer = readOfferTerms(v.terms[0]), taker = readAcceptTerms(v.terms[1]);
  const name = (s: number) => cleanName((s === 0 ? offer?.n : taker?.n) ?? '');
  return {
    id: hex(v.gameId), kind: offer?.s ? 'soak' : 'friend', offer: hex(v.offerId), host: v.me === 0, me: hex(v.keys[v.me]), opp: hex(v.keys[1 - v.me]),
    version: v.version, lexicon: hex(v.lexicon), state, myName: o.myName ?? name(v.me), oppName: name(1 - v.me), relays: o.relays, myTopic: o.myTopic,
    oppEps: o.oppEps, oppEpsAt: o.oppEpsAt ?? 0, oppIos: o.oppIos, oppFcm: o.oppFcm, oppNoPush: o.oppNoPush ?? (v.me === 1 && !!offer?.np), ...fromView(v), tc: v.tc, handicap: v.handicap,
    even: evenLuck(v.ruleset), acc: offer?.am && offer.lv ? { module: hex(unb64url(offer.am)), leaves: hex(unb64url(offer.lv)) } : undefined, acceptKey: v.me === 0 && v.accept ? [v.accept.key, hex(v.accept.id)] : undefined, created: o.created, updated: o.created,
    start: v.created,
  };
}

/** The claims a notification takes (sw.ts: each event, end and note of hers is announced once) — a visible page that
 *  applied it takes them too (apply.ts seen). An event's; */
export const notifiedKey = (id: string) => 'notified:' + id;
/** a game's end as it stands; */
export const endKey = (g: Pick<Game, 'id' | 'terminal'>) => g.terminal ? `notified:end:${g.id}:${g.terminal.end}:${g.terminal.provisional ? 1 : 0}` : '';
/** her proposal to end now, scores standing, by the position it stands at; */
export const proposeKey = (g: Pick<Game, 'id' | 'head'>) => `notified:propose:${g.id}:${g.head}`;
/** her note's (a rematch invite, time given), by what it says. */
export const noteKey = (gid: string, n: NotePayload | null) => n?.rm ? `notified:rm:${gid}:${n.rm}` : n?.give ? `notified:give:${gid}:${n.give}` : '';

/** Her rematch invite, while it can still be taken (an Offer lives 7 days from her note). */
export const rematchLive = (g: Pick<Game, 'rematch' | 'rematchAt'>, t = now()) => !!g.rematch && !!g.rematchAt && g.rematchAt + 7 * 864e5 > t;
/** Whether the game is decided for good (a claimed timeout stays open until conceded). */
export const over = (g: Pick<Game, 'terminal'>) => !!g.terminal && !g.terminal.provisional;
/** My seat. */
export const seat = (g: Pick<Game, 'host'>) => g.host ? 0 : 1;
/** The result as I see it: 'won' | 'lost' | 'tie' | 'none' (no result: a declined Accept). */
export function outcome(g: Pick<Game, 'terminal' | 'host'>): 'won' | 'lost' | 'tie' | 'none' | undefined {
  const t = g.terminal;
  if (!t || t.provisional) return undefined;
  // No result: turned away (4, 5), or both agreed to call it off (an abort concerning neither seat).
  if (t.end === 4 || t.end === 5 || (t.end === 3 && t.seat === 2)) return 'none';
  return t.winner === 2 ? 'tie' : t.winner === seat(g) ? 'won' : 'lost';
}

// ---- app terms and payloads (signed by the referee, read only here) ---------------------------------------------
// Each: version byte 0 ‖ UTF-8 JSON. Frozen at the closed beta with v1 (DESIGN §4).

/** The Offer's terms: name, link endpoint (`np`: a mailbox only, as the Accept's), relays (the build list's hash, or the
 *  list), max takers, soak, and the accounting module and leave table the game names (DESIGN §6b: their hashes,
 *  base64url). The referee caps terms at MAX_TERMS, 512 bytes (crates/referee event.rs): a 32-character name keeps
 *  either seat's well inside it. */
export interface OfferTerms { n: string; l?: Ep; r: string | [string, string, string][]; m?: number; s?: 1; am?: string; lv?: string; np?: 1 }
/** The Accept's terms: name, endpoints, standalone iOS, Chrome's push service, the endpoints a mailbox only (`np`: the
 *  Worker keeps her moves, this device shows no pushes: keys.ts mailboxOnly), the user agent (soak only). */
export interface AcceptTerms { n: string; ep?: Ep[]; ios?: 1; fcm?: 1; np?: 1; ua?: string }
/** An ack's payload: how and when the event arrived, my endpoints as they are now and their flags (as the Accept's), and
 *  the soak's measurements: the previous ack's publish to 2 operators' OKs, tap-to-rack, the previous push's arrival to
 *  its specific notification. */
export interface AckPayload { p: Path; dl: number; rt: number; ep?: Ep[]; ios?: 1; fcm?: 1; np?: 1; pl?: number; tr?: number; nt?: number }

const encode = (o: object) => { const j = utf8(JSON.stringify(o)); const b = new Uint8Array(1 + j.length); b.set(j, 1); return b; };
function decode(b: Uint8Array | undefined): Record<string, unknown> | null {
  if (!b || b[0] !== 0) return null;
  try { const v = JSON.parse(fromUtf8(b.subarray(1))); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}
const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const one = (v: unknown) => v === undefined || v === 1;
const eps = (v: unknown): Ep[] | undefined => Array.isArray(v) ? v.filter(epOk).slice(0, 4) : undefined;

/** A note's payload (Note: never stored by the referee, deduped by id): time given (DESIGN §7), a rematch invite, a chat
 *  line (DESIGN §7c: chat.ts), or the soak's test move. */
export interface NotePayload { give?: number; soak?: number; rm?: string; c?: string }

export const offerTerms = (t: OfferTerms) => encode(t);
/** The bytes an app payload of `o` takes (chat.ts keeps a line within a note's 512). */
export const encodeLen = (o: object) => encode(o).length;
export const notePayload = (t: NotePayload) => encode(t);
/** Any app payload (the soak's receipt notes: an ack payload and the noted id). */
export const appPayload = (o: object) => encode(o);
export function readNote(b: Uint8Array): NotePayload | null {
  const v = decode(b);
  if (!v) return null;
  const n = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0 ? x as number : undefined;
  // A rematch invite: an invite fragment only (peer input: never a URL of anyone's choosing).
  const rm = typeof v.rm === 'string' && /^#j=[A-Za-z0-9_-]{16,700}$/.test(v.rm) ? v.rm : undefined;
  // A chat line (peer text: chat.ts chatText cleans it before it is kept or shown).
  const c = typeof v.c === 'string' && v.c.length <= 1024 ? v.c : undefined;
  return { give: n(v.give), soak: n(v.soak), rm, c };
}
export const acceptTerms = (t: AcceptTerms) => encode(t);
export const ackPayload = (t: AckPayload) => encode(t);

export function readOfferTerms(b: Uint8Array): OfferTerms | null {
  const v = decode(b);
  if (!v || !str(v.n, 64) || !one(v.s) || !one(v.np)) return null;
  const r = typeof v.r === 'string' ? (/^[0-9a-f]{64}$/.test(v.r) ? v.r : null)
    : Array.isArray(v.r) && v.r.length && v.r.length <= 12 && v.r.every(x => Array.isArray(x) && x.length === 3 && typeof x[0] === 'string' && relayOk(x[0]) && str(x[1], 100) && str(x[2], 60)) ? v.r as [string, string, string][] : null;
  if (!r) return null;
  const m = Number.isSafeInteger(v.m) && (v.m as number) > 0 ? v.m as number : undefined;
  const h = (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x) ? x : undefined;
  return { n: v.n, l: epOk(v.l) ? v.l : undefined, r, m, s: v.s as 1 | undefined, am: h(v.am), lv: h(v.lv), np: v.np as 1 | undefined };
}
export function readAcceptTerms(b: Uint8Array): AcceptTerms | null {
  const v = decode(b);
  if (!v || !str(v.n, 64) || !one(v.ios) || !one(v.fcm) || !one(v.np) || (v.ua !== undefined && !str(v.ua, 200))) return null;
  return { n: v.n, ep: eps(v.ep), ios: v.ios as 1 | undefined, fcm: v.fcm as 1 | undefined, np: v.np as 1 | undefined, ua: v.ua as string | undefined };
}
export function readAck(b: Uint8Array): AckPayload | null {
  const v = decode(b);
  if (!v || !PATHS.includes(v.p as Path) || !Number.isSafeInteger(v.dl) || !Number.isSafeInteger(v.rt) || !one(v.ios) || !one(v.fcm) || !one(v.np)) return null;
  const ms = (x: unknown) => x === undefined || (Number.isSafeInteger(x) && (x as number) >= 0) ? x as number | undefined : undefined;
  return { p: v.p as Path, dl: v.dl as number, rt: v.rt as number, ep: eps(v.ep), ios: v.ios as 1 | undefined, fcm: v.fcm as 1 | undefined, np: v.np as 1 | undefined, pl: ms(v.pl), tr: ms(v.tr), nt: ms(v.nt) };
}

export const TOPIC = /^[A-Za-z0-9_-]{8,64}$/;
export const ptag = (e: { tags?: unknown }) =>
  Array.isArray(e.tags) ? (e.tags.find(t => Array.isArray(t) && t[0] === 'p') as string[] | undefined)?.[1] : undefined;

/** A relay an invite names: wss on a DNS name (dev builds: also ws and localhost) — never an IP literal or a local name
 *  in production (this device connects to it). */
export function relayOk(u: string): boolean {
  if (!/^wss?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~\/-]*)?$/.test(u) || u.length > 200) return false;
  if (import.meta.env.DEV) return true;
  let x: URL;
  try { x = new URL(u); } catch { return false; }
  const host = x.hostname.replace(/\.+$/, '');
  return x.protocol === 'wss:' && host.includes('.') && !/^[\d.]+$/.test(host) && !/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host);
}

/** An endpoint someone advertises: an https ntfy-API base on a DNS name (dev builds: also http and localhost) and a
 *  topic. Peers name these, and this device POSTs signed events and timer messages to them: never an IP literal or a
 *  local name in production. */
export const epOk = (e: unknown): e is Ep => {
  if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || e[0].length > 200 || typeof e[1] !== 'string' || !TOPIC.test(e[1])) return false;
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~\/-]*)?$/.test(e[0])) return false;
  if (import.meta.env.DEV) return true;
  // As the browser will resolve it (e.g. "0x7f.1" is 127.0.0.1).
  let u: URL;
  try { u = new URL(e[0]); } catch { return false; }
  const host = u.hostname.replace(/\.+$/, '');
  return u.protocol === 'https:' && host.includes('.') && !/^[\d.]+$/.test(host) && !host.startsWith('[')
    && !/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host);
};

/** DESIGN §6b's level gate (a UI threshold outside the pinned accounting, the same on both phones): the result's skill
 *  line, the luck-adjusted head-to-head and the head start's luck adjustment only where the game's mean score is at least
 *  this — below it weak play's fitted β is ~0.2–0.5 and taking luck out at β = 1 adds noise (PROBES.md "weak rungs");
 *  review keeps the luck numbers either way. `scores`: the board's, before any start. */
export const LEVEL_GATE = 350;
export const leveled = (scores: readonly number[]) => (scores[0] + scores[1]) / 2 >= LEVEL_GATE;

/** The name a player who typed none goes by. */
export const DEFAULT_NAME = 'Player';



/** Names reach the screen: no control or bidi-override characters, at most NAME_MAX characters (the name fields' cap). */
export const NAME_MAX = 32;
export const cleanName = (s: string) => [...s.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]|\u200d(?!\p{Extended_Pictographic})/gu, '').trim()].slice(0, NAME_MAX).join('').trim() || 'Your opponent';
