// A game against the bot (DESIGN §14 P0a): the engine in a worker plays the bot's seat and judges every placement
// live (score, words, validity); the record is saved after every turn.
import { createSignal, createResource, createMemo, on as onDep, Show, onCleanup } from 'solid-js';
import { Play, Scorebar, turnsLeft, mergeDraft, type Verdict } from './Board';
import { LAYOUT, parseLayout, labelOf, refusal, evenLuck, shaOf, tilesOf, TILES } from '../rules';
import { installed } from '../app';
import * as db from '../db';
import { hex } from '../util';
import { on, send } from '../bus';
import { leveled } from '../model';
import { describe, Review, ABOUT_EVEN, type ReviewMove } from './Review';
import { call, loadGame, openGame, openError, save, seed as newSeed, newBotGame, nextSeal, sealedSeed, botOf, credited, lastLevel, checkSeal, type LocalGame, type State, type PreviewOut } from '../engine';

const BOT_NAME = 'Bot';

/** What a game has under way (its opening, my confirmed move, the bot's answer): it goes on when its board is left, and only
 *  then is the game closed — or opened again on the next board. */
const under = new Map<string, Promise<unknown>>();
const settled = async (id: string) => { for (let p; (p = under.get(id)); ) { await p; if (under.get(id) === p) under.delete(id); } };

export function BotGame(props: { id: string; go: (h: string) => void }) {
  const move = <T,>(p: Promise<T>) => { under.set(props.id, p.catch(() => {})); return p; };
  let myLine = '', left = false;
  /** The `updated` of this tab's own last save (its "changed" broadcast isn't another tab's move). */
  let lastSaved = 0;
  const [g, setG] = createSignal<LocalGame>();
  const [st, setSt] = createSignal<State>();
  const [arrived, setArrived] = createSignal<number[]>([]);
  const [busy, setBusy] = createSignal('');
  const [err, setErr] = createSignal('');
  const [actErr, setActErr] = createSignal('');
  const [lastLine, setLastLine] = createSignal('');

  const [loaded, { refetch: reopen }] = createResource(() => props.id, async id => {
    await settled(id);
    const lg = !left && await loadGame(id);
    if (left) return false;
    if (!lg) throw new Error('This game isn’t on this device.');
    setG(lg);
    const s = await move(openGame(lg)).catch(async e => {
      // Refused by this version (DESIGN §4: dogfood games may break until the closed beta): kept, but marked so Home
      // lists it last, with a way to remove it.
      if (typeof e === 'number' && !lg.broken) await save({ ...lg, broken: true });
      throw new Error(openError(e));
    });
    if (left) return false;
    if (lg.broken) { const ok = { ...lg, broken: undefined }; await save(ok); setG(ok); }
    // (The last move's squares before the board shows: a move already made doesn't animate in.)
    if (lg.last) { setLastLine(lineFor(lg.last.seat === lg.me ? 'You' : BOT_NAME, lg.last)); if (lg.last.seat !== lg.me) setArrived(lg.last.tiles); }
    setSt(s);
    if (!s.over && s.toMove !== lg.me) move(botMove());
    return true;
  });
  onCleanup(() => { left = true; settled(props.id).then(() => call({ op: 'close', id: props.id })).catch(() => {}); });
  // Another tab or window played this game: reopen from its record (else this one would save over it).
  onCleanup(on(async m => {
    if (m.t !== 'changed' || (m.game && m.game !== props.id) || busy()) return;
    const lg = await loadGame(props.id);
    if (!lg || !g() || lg.updated <= g()!.updated || lg.updated === lastSaved) return;
    setG(lg);
    const s = await openGame(lg).catch(() => null);
    if (s) { setSt(s); if (lg.last) setLastLine(lineFor(lg.last.seat === lg.me ? 'You' : BOT_NAME, lg.last)); }
  }));

  const me = () => g()?.me ?? 0;
  // This game's board and tiles, memoized by stable keys so Shuffle (`setG({ ...g, order })`) never resets Play's verdict.
  const boardStr = createMemo(() => g()?.board ?? '');
  const layout = createMemo(onDep(boardStr, b => b ? parseLayout(b) : LAYOUT));
  const rulesetKey = createMemo(() => { const rs = g()?.ruleset; return rs ? hex(rs) : ''; });
  const tiles = createMemo(onDep(rulesetKey, () => g() ? tilesOf(g()!.ruleset) : TILES));
  const komi = () => (g()?.komi ?? 0) / 2;
  const start = () => Math.floor(komi());
  /** The rack order I chose, saved with the game (tile codes): only that field (a concurrent save of a move must not be
   *  overwritten by this record). */
  const keepOrder = (order: number[]) => {
    if (!g()) return;
    setG({ ...g()!, order });
    db.update<LocalGame>('local', props.id, c => c && { ...c, order });
  };
  const keepDraft = (draft: [number, number][] | undefined, was: string) => {
    db.update<LocalGame>('local', props.id, c => mergeDraft(c, draft, was));
  };
  const myTurn = () => !!st() && !st()!.over && st()!.toMove === me() && !busy();
  /** The engine's verdict on a placement; a refusal by the rules said for the case at hand. */
  const verdict = async (squares: [number, number, number][]): Promise<Verdict> => {
    try { return await call<PreviewOut>({ op: 'preview', id: props.id, squares: squares.flat() }); }
    catch (e) { throw typeof e === 'number' ? refusal(e, squares.length, !st()?.board.some(c => c)) : String(e); }
  };

  /** Saved, or the engine goes back to the game as it was saved: the next try would otherwise land on the wrong side. */
  async function keep(next: LocalGame) {
    lastSaved = next.updated;
    let saved: LocalGame;
    try { saved = await save(next); } catch (e) { await openGame(g()!).catch(() => {}); throw e; }
    setG(saved);
  }

  async function after(res: { state: State }, mine: boolean, enc: Uint8Array, score: number, exch: number[] = []) {
    const lg = g()!, s = res.state, before = st()!;
    const d = describe(enc, s.board, layout(), tiles());
    const last = { seat: mine ? lg.me : 1 - lg.me, score, tiles: d.cells, kind: d.kind, words: d.words } as LocalGame['last'];
    // My moves keep the position they were made from, for the review after the game.
    const pos = mine ? { board: [...before.board], rack: [...before.racks[lg.me]], tiles: d.cells.length, enc: [...enc], exch: exch.length ? [...exch] : undefined } : {};
    const history = [...(lg.history ?? []), { seat: last!.seat, kind: d.kind, words: d.words, score, ...pos }].slice(-200);
    const next: LocalGame = { ...lg, record: s.record, over: s.over, scores: s.scores, myTurn: !s.over && s.toMove === lg.me, updated: Date.now(), last, history,
      // The engine's end reason (Local.ended); a claim or resignation was recorded by its own path already.
      end: s.over ? lg.end ?? (s.ended === 4 ? 'cap' : 'out') : undefined };
    // Kept from eviction once a game is finished (Firefox asks the player: only in the installed app there).
    if (s.over && (installed() || !/Firefox\//.test(navigator.userAgent))) navigator.storage?.persist?.().catch(() => {});
    await keep(next);
    setArrived(mine ? [] : d.cells);
    // The board first: the words and scores update once the arriving tiles have landed.
    if (!mine && !left && d.cells.length) { setSt({ ...s, scores: st()!.scores, toMove: st()!.toMove, over: false, outcome: undefined }); await new Promise(r => setTimeout(r, 450 + 120 * d.cells.length)); }
    setSt(s);
    const line = lineFor(mine ? 'You' : BOT_NAME, last!);
    setLastLine(mine ? line : (myLine ? myLine + ' ' : '') + line);
    myLine = mine ? line : '';
  }

  /** My move (Play has had the confirming tap); the bot answers once it's saved. */
  async function playMove(enc: Uint8Array, exchanged: number[] = []) {
    setActErr('');
    const res = await call<{ score: number; state: State }>({ op: 'play', id: props.id, encoded: enc, exchanged })
      .catch(e => { throw typeof e === 'number' ? refusal(e, enc[0] >= 2 ? enc.slice(4).filter(c => c).length : 0, !st()?.board.some(c => c)) : String(e); });
    await after(res, true, enc, res.score, exchanged);
    if (!res.state.over) move(botMove());
  }

  async function botMove() {
    setErr(''); setBusy(`${BOT_NAME} is thinking…`);
    await new Promise(r => setTimeout(r, 700));
    try {
      // (A sealed game's bot draws its randomness from the sealed seed too: the whole game follows from the deal.)
      // (The record grows with every turn: its length numbers the turn, history being capped.)
      const x = g()!, turn = x.record.length;
      const seed = x.seal ? BigInt('0x' + hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(await sealedSeed(x.seal) + ':' + turn)))).slice(0, 16)).toString() : newSeed();
      const res = await call<{ encoded: Uint8Array; exchanged: Uint8Array; score: number; state: State; claimed?: true }>({ op: 'bot', id: props.id, seed });
      if (res.claimed) { await ended(res.state, 'claimed-bot'); return; }
      await after(res, false, res.encoded, res.score);
    } catch (e) { setErr(String((e as Error)?.message ?? e)); }
    finally { setBusy(''); }
  }

  /** A game ended by a claim (DESIGN §2: on one's own turn after five scoreless turns, scores standing) or resignation. */
  async function ended(s: State, end: NonNullable<LocalGame['end']>) {
    const lg = g()!;
    const next: LocalGame = { ...lg, record: s.record, over: s.over, scores: s.scores, myTurn: false, updated: Date.now(), end };
    await keep(next);
    setErr('');
    setSt(s);
  }
  const claim = async () => {
    if (busy() || !confirm('End the game now? The scores stand.')) return;
    setActErr('');
    try { await ended(await call<State>({ op: 'claim', id: props.id }), 'claimed'); }
    catch (e) { setActErr(String((e as Error)?.message ?? e)); }
  };

  const resign = async () => {
    if (busy() || !confirm('Resign this game?')) return;
    setActErr('');
    try { await ended(await call<State>({ op: 'resign', id: props.id, seat: me() }), 'resigned'); }
    catch (e) { setActErr(String((e as Error)?.message ?? e)); }
  };

  const result = () => {
    const o = st()?.outcome;
    if (!o) return '';
    const [a, b] = [o[me()], o[1 - me()]];
    // Scores with the second player's start; the engine names the winner (-1: a tie, which stands). A resignation decides
    // outright whatever the scores (only the human resigns in bot games).
    const [ka, kb] = me() === 1 ? [a + start(), b] : [a, b + start()];
    const score = `You ${ka}, ${BOT_NAME} ${kb}${start() ? ` (with the second player’s ${start()}-point start)` : ''}.`;
    if (g()?.end === 'resigned') return `You resigned: ${BOT_NAME} wins. ${score}`;
    const why = g()?.end === 'claimed' ? 'You ended it after five scoreless turns; the scores stand. '
      : g()?.end === 'claimed-bot' ? `${BOT_NAME} ended it after five scoreless turns; the scores stand. `
      : g()?.end === 'cap' ? 'The game reached its turn limit; the scores stand. '
      : 'The bag is empty and the last turns are played. ';
    return why + (o[2] === -1 ? 'A tie' : o[2] === me() ? 'You won' : `${BOT_NAME} won`) + '. ' + score;
  };
  /** DESIGN §6b: the result screen credits skill rather than blaming the bag — "You lost by 12 · you outplayed Bot by
   *  18" once the engine's accounting is ready, credit for the side that outplayed only, nothing beside the score inside
   *  the "about even" band or after a resignation (which decides outright); luck numbers live in review. The margin is the spread less my luck minus the
   *  bot's (its own sampling luck included: its lucky picks among near-equal moves). */
  // Computed once when the game ends and kept with it (DESIGN §6b: a later engine mustn't change a finished game's numbers).
  // Its even-luck choices re-checked after (CHECK takes longer than LUCK), kept with it too.
  const [luck] = createResource(() => st()?.over && props.id, async id => {
    const kept = g()?.luck ?? (await loadGame(id))?.luck;
    const l = kept ?? await call<Luck>({ op: 'luck', id }).catch(() => null);
    const cur = !kept && l && await loadGame(id);
    if (l && cur && cur.over) { const next = { ...cur, luck: l }; lastSaved = next.updated; await save(next); setG(next); }
    if (l && !g()?.check && g()?.acc) recheck(id);
    return l;
  });
  async function recheck(id: string) {
    const c = await call<LocalGame['check'] | null>({ op: 'check', id }).catch(() => null);
    const cur = c && await loadGame(id);
    if (c && cur?.over && !cur.check) { const next = { ...cur, check: c }; lastSaved = next.updated; await save(next); setG(next); }
  }
  /** My spread (with the second player's start), my luck less the bot's, and the margin after luck (spread − luck). */
  const margins = createMemo(() => {
    const s = st(), l = luck();
    if (!s?.over || !s.outcome) return null;
    const [a, b] = me() === 1 ? [s.scores[1] + start(), s.scores[0]] : [s.scores[0], s.scores[1] + start()];
    // (No draw luck: a game that names no accounting.)
    const lk = l?.draw ? luckOf(l, me()) - luckOf(l, 1 - me()) : undefined;
    return { spread: a - b, lk, adj: lk === undefined ? undefined : a - b - lk };
  });
  const [sealOk, setSealOk] = createSignal<boolean | undefined>(undefined);
  /** What CHECK found of the even-luck choices (DESIGN §7c: every block choice re-verifiable). */
  const choicesLine = () => {
    const c = g()?.check;
    if (!evenLuck(g()?.ruleset ?? new Uint8Array())) return '';
    if (!c) return ' (the even-luck choices aren’t re-checked yet)';
    return c.differ.length ? `, but ${c.differ.length} of the ${c.checked} even-luck choices differ from the steering — Report a problem` : `, and all ${c.checked} even-luck choices re-steer the same`;
  };
  // The next game's sealed deal, shown before "Play again" cuts it.
  const [next] = createResource(() => st()?.over, () => nextSeal());
  // No skill line against a bot where taking luck out at β = 1 adds noise (DESIGN §6b; engine.ts BOTS `credit`).
  const uncredited = () => !g() || !credited(g()!);
  /** My moves with the position each was made from (kept in the history for this). */
  const myMoves = (): ReviewMove[] => (g()?.history ?? []).filter(h => h.seat === g()!.me && h.board && h.rack && h.enc)
    .map(h => ({ board: h.board!, rack: h.rack!, enc: h.enc!, exch: h.exch, kind: h.kind, words: h.words, score: h.score, tiles: h.tiles ?? 0 }));
  const adjusted = () => {
    const m = margins();
    if (!m || g()?.end === 'resigned') return '';
    const by = m.spread === 0 ? 'A tie' : m.spread > 0 ? `You won by ${m.spread}` : `${BOT_NAME} won by ${-m.spread}`;
    // Against such a bot, or below the level gate, nothing beside the score (DESIGN §6b: β = 1 adds noise there): review
    // keeps the luck numbers.
    if (uncredited() || !leveled(st()!.scores)) return by;
    if (m.adj === undefined) return luck.loading ? by + ' · …' : by;
    // Only the side that outplayed is credited; the other sees just the score (DESIGN §6b: "Ana outplayed you" shown to
    // the winner could sour family games) — here, only "you outplayed".
    return m.adj >= ABOUT_EVEN ? `${by} · you outplayed ${BOT_NAME} by ${m.adj}` : by;
  };
  /** Leftover tiles at the end (they count nothing: DESIGN §2). */
  const leftovers = () => {
    const s = st();
    if (!s?.over) return '';
    // (Rack code 0 is a blank.)
    const l = (r: Uint8Array) => [...r].map(c => c ? labelOf(c, tiles()) : 'blank').join(' ') || 'none';
    return `Tiles left: you ${l(s.racks[me()])} · ${BOT_NAME} ${l(s.racks[1 - me()])}`;
  };

  return (
    <Show when={!loaded.error} fallback={<div class="card"><p>{String(loaded.error?.message ?? loaded.error)}</p>
      <div class="row gap-top">
        <Show when={!g()?.broken}><button class="primary" disabled={loaded.loading} onClick={() => reopen()}>Try again</button></Show>
        <button classList={{ primary: !!g()?.broken }} onClick={async () => { const id = await newBotGame(lastLevel()); location.hash = '#/b/' + id; }}>New game against the bot</button>
        <button onClick={async () => { if (confirm('Remove this game from this device?')) { await db.del('local', props.id); send({ t: 'changed' }); location.hash = '#/'; } }}>Remove this game</button>
      </div></div>}>
      <Show when={st()} fallback={<div class="card">Setting up the board (the first time takes a few seconds)…</div>}>
        <div class="back-bar"><a class="back muted" href="#/">‹ Games</a><span class="muted small"> · vs the bot · {botOf(g()!).name}</span></div>
        <div class="card game">
          <Play layout={layout()} tiles={tiles()} board={st()!.board} rack={st()!.racks[me()]} arrived={arrived()} myTurn={myTurn()} over={st()!.over} bag={st()!.bag}
            verdict={verdict} play={enc => move(playMove(enc))} exchange={tiles => move(playMove(Uint8Array.from([1, tiles.length]), tiles))} pass={() => move(playMove(Uint8Array.from([0])))}
            order={g()?.order} onOrder={keepOrder} draft={g()?.draft} onDraft={keepDraft} waitingPlay={st()!.toMove === me() ? undefined : `${BOT_NAME}’s turn`} busy={busy()} list={g()?.lex?.graph && shaOf(g()!.lex!.graph)}
            // DESIGN §2: after five scoreless turns the player to move may end it, scores standing.
            actions={<Show when={st()!.mayClaimEnd}><button class="wide" onClick={claim}>End the game</button></Show>}
            top={<>
              <Scorebar me={st()!.scores[me()] + (me() === 1 ? start() : 0)} opp={st()!.scores[1 - me()] + (me() === 0 ? start() : 0)} oppName={BOT_NAME}
                turn={st()!.over ? undefined : st()!.toMove === me() ? 'me' : 'opp'}
                middle={!st()!.over && st()!.finalTurns ? turnsLeft(st()!.finalTurns!, !st()!.racks[1 - st()!.toMove].length) : `${st()!.bag} in the bag`} />
              {/* (The bot stuck — its tables didn't load: said here, on screen whatever the phone, the reason last.) */}
              <Show when={!err()} fallback={<p class="bad lastmove" role="alert">The bot couldn’t move. <button class="link" onClick={() => move(botMove())}>Try again</button> <span class="muted">({err()})</span></p>}>
              <Show when={lastLine()} fallback={<p class="muted lastmove">{me() === 1 ? `The bot moves first${start() ? `; you start with ${start()} points` : ''}.` : `You move first${start() ? `; the bot starts with ${start()} points` : ''}.`}</p>}>
                <p class="muted lastmove" aria-live="polite">{lastLine()}</p>
              </Show>
              </Show>
            </>}
            bottom={<>
              <Show when={st()!.over}>
                <p class="big">{result()}</p>
                <Show when={adjusted()}><p class="skill">{adjusted()}</p></Show>
                <p class="muted">{leftovers()}</p>
                {/* DESIGN §7c "are the bots rigged?": the sealed deal, checkable, one tap away (no hex on the result screen). */}
                <Show when={g()?.seal}>{s => (
                  <details class="muted small seal">
                    <summary>Check the deal</summary>
                    <p>This game’s deal was sealed before it began, and your tap at {/^\d+$/.test(s().cut) ? new Date(Number(s().cut)).toLocaleTimeString() : s().cut.slice(0, 8)} cut it: every draw came from it. <Show when={sealOk() === undefined} fallback={<span class={sealOk() ? 'ok' : 'bad'}>{sealOk() ? `Checked: the draws match the sealed deal${choicesLine()}.` : 'It doesn’t check out — Report a problem.'}</span>}><button class="link" onClick={() => checkSeal(g()!).then(setSealOk, () => setSealOk(false))}>Check it</button></Show></p>
                    <p>Commitment <code class="wrap">{s().commit}</code></p><p>Secret <code class="wrap">{s().secret}</code></p><p>Cut <code class="wrap">{s().cut}</code></p>
                    <Show when={g()?.acc}>{a => <p>Accounting module <code class="wrap">{a().module}</code>, leave table <code class="wrap">{a().leaves}</code></p>}</Show>
                    <p>The commitment is SHA-256 of the text of the secret’s hex digits, the accounting module’s and the leave table’s, joined by colons; the seed is the first 8 bytes of SHA-256 of the text of the secret’s hex digits followed by the cut’s digits, read big-endian.</p>
                    <Show when={next()}><p>The next game’s deal is sealed already (“Play again” cuts it): its commitment is <code class="wrap">{next()!.commit}</code></p></Show>
                  </details>
                )}</Show>
                <Review moves={myMoves()} layout={layout()} tiles={tiles()} opp={BOT_NAME} margin={g()?.end === 'resigned' || uncredited() || !leveled(st()!.scores) ? undefined : margins()?.adj}
                  luck={luck()?.draw ? { me: luckOf(luck()!, me()), opp: luckOf(luck()!, 1 - me()) } : null}
                  review={h => call({ op: 'review', id: props.id, board: Uint8Array.from(h.board), rack: Uint8Array.from(h.rack), encoded: Uint8Array.from(h.enc), exchanged: h.exch ? Uint8Array.from(h.exch) : undefined })} />
                <div class="row gap-top"><button class="primary" disabled={!!busy()} onClick={async () => { setBusy('Setting up…'); try { props.go('#/b/' + await newBotGame(botOf(g()!).level, 1 - me(), evenLuck(g()!.ruleset ?? new Uint8Array()))); } finally { setBusy(''); } }}>Play again</button></div>
              </Show>
              <Show when={!st()!.over && g()?.seal}><p class="muted small seal">This game’s deal is sealed: you can check every draw when it ends.</p></Show>
              <Show when={actErr()}><p class="bad" role="alert">{actErr()}</p></Show>
              <Show when={!st()!.over}><p class="resign"><button class="link" disabled={!!busy()} onClick={resign}>Resign this game</button></p></Show>
              <Show when={g()?.history?.length}>
                <details><summary>Moves</summary>
                  <ol class="history" reversed start={g()!.history!.length}>{[...(g()!.history ?? [])].reverse().slice(0, 60).map(h => <li>{h.seat === me() ? 'You' : BOT_NAME}: {h.kind === 'pass' ? 'passed' : h.kind === 'exchange' ? 'exchanged' : <>{h.words.map((w, i) => <>{i ? ', ' : ''}<a href={`#/words/${shaOf(g()!.lex?.graph ?? '')}/${w}`}>{w}</a></>)} {h.score}</>}</li>)}</ol>
                </details>
              </Show>
              <p class="muted small legend">2L / 3L: the letter counts double / triple · 2W / 3W: the word counts double / triple</p>
            </>} />
        </div>
      </Show>
    </Show>
  );
}

/** What the engine worker's `luck` op gives (points): each seat's draw luck (null: the game names no accounting) and
 *  each bot seat's sampling luck. */
type Luck = NonNullable<LocalGame['luck']>;
/** A seat's luck: its draws', plus, for a bot, its own sampling's. */
const luckOf = (l: Luck, seat: number) => l.draw![seat] + (l.sampling[seat] ?? 0);

function lineFor(who: string, l: NonNullable<LocalGame['last']>): string {
  if (l.kind === 'pass') return `${who} passed.`;
  if (l.kind === 'exchange') return `${who} exchanged tiles.`;
  const ws = l.words ?? [];
  return `${who} played ${ws.length ? ws.slice(0, -1).join(', ') + (ws.length > 1 ? ' and ' : '') + ws[ws.length - 1] : 'a word'} for ${l.score}.`;
}
