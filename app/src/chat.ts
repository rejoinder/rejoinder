// Friend chat (DESIGN §7c, §14): presets and free text as the referee's NOTE events (`c` in the app's note payload, model.ts),
// kept per game on this device only. Never pushed (it arrives live, or with the next catch-up), never in a notification,
// never in the log a report carries.
import * as db from './db';
import { encodeLen } from './model';

/** A line: its note's id, whose, the text, its signing time (ms: the sender's clock); `unread`: hers, not seen yet. */
export interface ChatLine { id: string; mine: boolean; text: string; at: number; unread?: true }
/** A game's chat: its lines oldest first. */
export interface Chat { lines: ChatLine[] }
const KEEP = 100;
/** The longest line, in characters (its note payload stays within the referee's 512 bytes besides: chatText). */
export const CHAT_MAX = 200;
export const PRESETS = ['Nice word!', 'Good game!', 'Thanks!', 'Good luck!', 'Your turn whenever', 'Back soon'];
export const chatKey = (game: string) => 'chat:' + game;
/** A friend muted (by identity, else by game): their lines are kept, hidden, never unread. */
export const muteKey = (who: string) => 'mute:' + who;

/** A line as it may travel and show: no control or bidi-override characters, one line, at most CHAT_MAX characters and
 *  what fits a note's payload. */
export function chatText(s: string): string {
  let cps = [...s.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]|\u200d(?!\p{Extended_Pictographic})/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, CHAT_MAX);
  while (cps.length && encodeLen({ c: cps.join('') }) > 512) cps = cps.slice(0, -1);
  return cps.join('').trim();
}

/** Lines added to a chat (by event id once, oldest first by signing time, the last KEEP kept): hers unread, a new line of
 *  mine marking hers before it read (I was in the chat; a copy of mine coming back marks nothing). `here`: sent from this
 *  device just now — after every line shown, whatever the clocks say, and everything before it read. Her lines are kept
 *  while she's muted too — hidden, never unread. */
export function appendChat(c: Chat | undefined, add: ChatLine[], muted = false, here = false): Chat {
  let lines = [...(c?.lines ?? [])];
  let read = -Infinity;
  for (const l0 of add) {
    if (lines.some(x => x.id === l0.id)) continue;
    const l = here ? { ...l0, at: Math.max(l0.at, ...lines.map(x => x.at + 1)) } : l0;
    lines.push(!l.mine && !muted ? { ...l, unread: true } : l);
    if (l.mine) read = Math.max(read, l.at);
  }
  if (read > -Infinity) lines = lines.map(({ unread, ...l }) => unread && l.at > read ? { ...l, unread } : l);
  lines.sort((a, b) => a.at - b.at);
  return { lines: lines.slice(-KEEP) };
}

export const chatOf = (game: string) => db.kv.get<Chat>(chatKey(game));
/** Her lines not seen yet. */
export const unread = (c?: Chat) => (c?.lines ?? []).filter(l => l.unread);
/** Her lines read; whether any was unread (only then is anything written — and worth saying). */
export async function markSeen(game: string): Promise<boolean> {
  let any = false;
  await db.kv.update<Chat>(chatKey(game), c => { any = !!c && unread(c).length > 0; return any ? { lines: c!.lines.map(({ unread: _, ...l }) => l) } : undefined; });
  return any;
}
