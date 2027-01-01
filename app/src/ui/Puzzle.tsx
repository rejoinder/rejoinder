// The daily puzzle (DESIGN §10): five turns of a duplicate, the same racks for everyone on a date. Each turn the player
// places a move, scored against the turn's top; then the master move carries the board on. The day's % is its total
// over the total of the tops. The engine worker holds the day (engineWorker.ts `puzzle*` ops).
import { createSignal, createResource, createMemo, onCleanup, For, Show } from 'solid-js';
import { Play, type Verdict } from './Board';
import { describe, after } from './Review';
import { call, type PuzzleDay, type PreviewOut } from '../engine';
import { layoutOf, tilesOf, refusal, shaOf } from '../rules';
import { today, packFor, puzzleId, dateOf, progress, keep, percent, shareText, type Progress } from '../puzzle';

export default function PuzzlePage(props: { share: (text: string) => void }) {
  const [day, setDay] = createSignal(today());
  return <Show when={day()} keyed>{d => <Day day={d} next={() => setDay(today())} share={props.share} />}</Show>;
}

/** One day's puzzle; left open past midnight it offers the next (`next`), never taking its place unasked: it may be half
 *  played. */
function Day(props: { day: number; next: () => void; share: (text: string) => void }) {
  const day = props.day, pack = packFor(day);
  const [late, setLate] = createSignal(false);
  const look = () => setLate(today() > day);
  const timer = setInterval(look, 30_000);
  document.addEventListener('visibilitychange', look);
  onCleanup(() => { clearInterval(timer); document.removeEventListener('visibilitychange', look); });
  const D = pack && { pack: pack.pack, graph: pack.graph, day };
  const id = pack ? puzzleId(day, pack) : '';
  const [prog, setProg] = createSignal<Progress>();
  const [data, { refetch }] = createResource(() => D, async d => { setProg((await progress(id)) ?? { played: [], tops: [] }); return call<PuzzleDay>({ op: 'puzzle', day: d }); });
  // Guard reads so an error doesn't throw inside eager memos before the error card renders.
  const dayData = () => data.error ? undefined : data();
  /** The turn just played, its result shown until "Next". */
  const [shown, setShown] = createSignal<number | null>(null);
  const layout = createMemo(() => dayData() ? layoutOf(dayData()!.ruleset) : null);
  const tiles = createMemo(() => dayData() ? tilesOf(dayData()!.ruleset) : undefined);
  const turn = () => prog()?.played.length ?? 0;
  const n = () => dayData()?.racks.length ?? 5;

  async function record(t: number, score: number, enc?: Uint8Array) {
    const p = prog()!;
    if (p.played.length !== t) return;
    const next: Progress = { played: [...p.played, { score, enc: enc && [...enc] }], tops: data()!.topScores };
    await keep(id, next);
    setProg(next); setShown(t);
  }
  const verdict = async (squares: [number, number, number][]): Promise<Verdict> => {
    const t = turn();
    try { return await call<PreviewOut>({ op: 'puzzlePreview', day: D!, turn: t, squares: squares.flat() }); }
    catch (e) { throw typeof e === 'number' ? refusal(e, squares.length, !data()!.boards[t].some(c => c)) : String(e); }
  };
  const play = async (enc: Uint8Array) => {
    const t = turn();
    const score = await call<number>({ op: 'puzzleScore', day: D!, turn: t, encoded: enc }).catch(e => { throw typeof e === 'number' ? refusal(e, 0, false) : String(e); });
    await record(t, score, enc);
  };
  /** What a move did, in words, on turn t's board. */
  const said = (t: number, enc: ArrayLike<number>, score: number) => {
    const e = Uint8Array.from(enc), d = describe(e, after(data()!.boards[t], e, layout()!.cols), layout()!, tiles());
    return `${d.words.join(', ') || 'a move'} for ${score}`;
  };
  const pct = (t: number) => Math.round(100 * prog()!.played[t].score / data()!.topScores[t]);
  const sumTo = (t: number) => prog()!.played.slice(0, t).reduce((a, x) => a + x.score, 0);
  const topsTo = (t: number) => data()!.topScores.slice(0, t).reduce((a, b) => a + b, 0);

  return (
    <Show when={pack} fallback={<div class="card"><p>This version of Rejoinder has no puzzle for today: reload while online to update.</p></div>}>
      <div class="back-bar"><a class="back muted" href="#/">‹ Games</a></div>
      <Show when={late()}><div class="card banner"><b>Today’s puzzle is out.</b> <button class="primary" onClick={() => props.next()}>Play it</button></div></Show>
      <Show when={!data.error} fallback={<div class="card"><p>Today’s puzzle couldn’t be opened ({String(data.error?.message ?? data.error)}).</p><div class="row gap-top"><button class="primary" disabled={data.loading} onClick={() => refetch()}>Try again</button></div></div>}>
        <Show when={dayData()} fallback={<div class="card">Setting up today’s puzzle…</div>}>
          <div class="card game">
            <h2>Daily puzzle · {dateOf(day)}</h2>
            <Show when={shown() !== null} fallback={
              <Show when={turn() < n()} fallback={<Done />}>
                <Play layout={layout()!} tiles={tiles()} board={data()!.boards[turn()]} rack={data()!.racks[turn()]} myTurn over={false}
                  verdict={verdict} play={play} list={shaOf(pack!.graph)}
                  top={<p class="muted puzzle-line">Turn {turn() + 1} of {n()}: find the highest-scoring move. {turn() ? `So far ${sumTo(turn())} of a possible ${topsTo(turn())}.` : 'Everyone gets the same racks today.'}</p>}
                  actions={<button onClick={() => confirm('Skip this turn? It scores nothing.') && record(turn(), 0)}>Skip</button>} />
              </Show>}>
              {(() => {
                const t = shown()!, top = data()!.tops[t], mine = prog()!.played[t];
                // The board with my move when I missed the top (the top a tap away), else with the top.
                const missed = !!mine.enc && mine.score < data()!.topScores[t];
                const [onBoard, setOnBoard] = createSignal<'mine' | 'top'>(missed ? 'mine' : 'top');
                const enc = () => onBoard() === 'mine' ? Uint8Array.from(mine.enc!) : top;
                const board = () => after(data()!.boards[t], enc(), layout()!.cols);
                return <>
                  <Play layout={layout()!} tiles={tiles()} board={board()} rack={[]} arrived={describe(enc(), board(), layout()!, tiles()).cells} myTurn={false} over
                    verdict={async () => { throw ''; }} play={async () => {}}
                    top={<div class="puzzle-turn">
                      <p class="muted">Turn {t + 1} of {n()}</p>
                      <p class="big">{pct(t)}% of the top score</p>
                      <p>{!mine.enc ? 'You skipped this turn.' : mine.score === data()!.topScores[t] ? `You found the top: ${said(t, mine.enc, mine.score)}.` : `You played ${said(t, mine.enc, mine.score)}; the top was ${said(t, top, data()!.topScores[t])}.`}{!mine.enc ? ` The top was ${said(t, top, data()!.topScores[t])}.` : ''}</p>
                      <Show when={t + 1 < n() && [...data()!.masters[t]].join() !== [...top].join()}><p class="muted">Everyone goes on from {said(t, data()!.masters[t], data()!.masterScores[t])}, the best move by score and leave.</p></Show>
                      <div class="row">
                        <button class="primary" onClick={() => setShown(null)}>{t + 1 < n() ? 'Next turn' : 'See the result'}</button>
                        <Show when={missed}><button onClick={() => setOnBoard(onBoard() === 'mine' ? 'top' : 'mine')}>{onBoard() === 'mine' ? 'Show the top' : 'Show my move'}</button></Show>
                      </div>
                    </div>} />
                </>;
              })()}
            </Show>
          </div>
        </Show>
      </Show>
    </Show>
  );

  function Done() {
    return <div class="puzzle-done">
      <p class="big">{percent(prog()!)}% of the top scores · {sumTo(n())} of {topsTo(n())}</p>
      <ol><For each={prog()!.played}>{(x, t) => <li>{x.enc ? said(t(), x.enc, x.score) : 'Skipped'} · {pct(t())}% <span class="muted">{x.score === data()!.topScores[t()] ? '(the top)' : `(top: ${said(t(), data()!.tops[t()], data()!.topScores[t()])})`}</span></li>}</For></ol>
      <div class="row"><button class="primary" onClick={() => props.share(shareText(id, prog()!))}>Share your result</button></div>
      <p class="muted small">The share says only the percentages, not the words.{late() ? '' : ' A new puzzle tomorrow.'}</p>
    </div>;
  }
}
