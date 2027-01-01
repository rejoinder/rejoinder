// Friend chat (DESIGN §7c, §14): a compact panel under the board, closed unless opened — its summary her newest unread line
// — with presets and a line of free text as notes (games.ts sendChat), her lines as they come (never pushed: live, or with
// the next catch-up), and muting her.
import { createSignal, createEffect, createMemo, For, Index, Show } from 'solid-js';
import * as db from '../db';
import { send } from '../bus';
import { now } from '../clock';
import { sendChat } from '../games';
import { chatOf, unread, markSeen, muteKey, PRESETS, CHAT_MAX } from '../chat';
import { over, type Game } from '../model';
import { live } from './live';

/** A finished game's chat closes a week after it ended: its notes no longer reach her (sync.ts sources leaves it alone). */
const OPEN_AFTER = 7 * 864e5;

export function Chat(props: { g: Game }) {
  const who = () => props.g.oppIdentity ?? props.g.id;
  const data = live(async () => ({ chat: await chatOf(props.g.id), muted: !!(await db.kv.get(muteKey(who()))) }), props.g.id);
  const [open, setOpen] = createSignal(false);
  const [text, setText] = createSignal('');
  const [err, setErr] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  // (Muted, her lines are kept but not shown, and none of them is unread.)
  const lines = () => (data()?.chat?.lines ?? []).filter(l => l.mine || !data()?.muted);
  const fresh = () => data()?.muted ? [] : unread(data()?.chat);
  // (From when this device first held it decided: a resignation or a timeout can come days after the last move.)
  const closed = () => over(props.g) && now() - (props.g.endedAt ?? props.g.updated) > OPEN_AFTER;
  // Read once it's open (and while it stays open, as her lines come).
  createEffect(() => { if (open() && fresh().length) markSeen(props.g.id).then(any => { if (any) send({ t: 'changed', game: props.g.id }); }); });
  let list: HTMLOListElement | undefined;
  // The newest line in sight as the panel opens and as one comes — not at every re-read, under a player reading further up.
  const newest = createMemo(() => lines().at(-1)?.id);
  createEffect(() => { newest(); if (open() && list) list.scrollTop = list.scrollHeight; });
  /** `typed`: the input's text (a preset leaves a draft there alone). */
  const say = async (t: string, typed = false) => {
    if (busy() || !t.trim()) return;
    setErr(''); setBusy(true);
    if (typed) setText('');
    try { await sendChat(props.g.id, t); }
    catch (e) { if (typed) setText(x => x ? `${t} ${x}` : t); setErr('Not sent: ' + String((e as Error)?.message ?? e)); }
    finally { setBusy(false); }
  };
  // (Every game with her follows: muting is per friend.)
  const mute = async (on_: boolean) => { await (on_ ? db.kv.set(muteKey(who()), true) : db.kv.del(muteKey(who()))); send({ t: 'changed' }); };
  // (A line from another day says which: a correspondence game's lines can be days apart.)
  const time = (at: number) => new Date(at).toDateString() === new Date(now()).toDateString()
    ? new Date(at).toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' })
    : new Date(at).toLocaleString('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  /** The summary: her newest unread line when there is one (it's what's new), else what the panel is. */
  const summary = () => {
    const f = fresh();
    if (data()?.muted) return `Chat · ${props.g.oppName}’s messages muted`;
    return f.length ? `${props.g.oppName}: “${f[f.length - 1].text}”${f.length > 1 ? ` (+${f.length - 1} more)` : ''}` : lines().length ? `Chat (${lines().length})` : 'Chat';
  };
  return (
    <details class="card chat" open={open()} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary classList={{ turn: fresh().length > 0 }}>{summary()}</summary>
      {/* (The list there even while empty: a live region added with its first line isn't read out. Lines kept across re-reads:
          made anew, all of them would be.) */}
      <ol class="chat-lines" ref={list} aria-live="polite">
        <Index each={lines()}>{l => (
          <li classList={{ mine: l().mine }}><span class="muted small">{l().mine ? 'You' : <bdi>{props.g.oppName}</bdi>} · {time(l().at)}</span> {l().text}</li>
        )}</Index>
      </ol>
      <Show when={!lines().length && !closed() && !data()?.muted}><p class="muted small">Say something to {props.g.oppName}: no notification is sent, they see it in the game.</p></Show>
      <Show when={!data()?.muted} fallback={<p class="muted small">You muted {props.g.oppName}’s messages. <button class="link" onClick={() => mute(false)}>Unmute</button></p>}>
        <Show when={!closed()} fallback={<p class="muted small">This game ended over a week ago: its chat is closed.</p>}>
          <div class="presets">
            <For each={PRESETS}>{p => <button disabled={busy()} onClick={() => say(p)}>{p}</button>}</For>
          </div>
          <form class="row gap-top" onSubmit={e => { e.preventDefault(); say(text(), true); }}>
            <input class="chat-input" placeholder="A message" maxLength={CHAT_MAX} value={text()} onInput={e => setText(e.currentTarget.value)} aria-label={`Message to ${props.g.oppName}`} />
            <button type="submit" disabled={busy() || !text().trim()}>Send</button>
          </form>
          <Show when={err()}><p class="bad small" role="alert">{err()}</p></Show>
        </Show>
        <p class="small"><button class="link muted" onClick={() => mute(true)}>Mute {props.g.oppName}’s messages</button></p>
      </Show>
    </details>
  );
}
