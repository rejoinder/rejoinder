// The daily puzzle's day (DESIGN §10): which pack plays it and what the player has done, so Home can say so without
// the engine. The puzzle itself is the engine worker's (engineWorker.ts `puzzle*` ops); its page is ui/Puzzle.tsx.
import * as db from './db';
import { LEXICON, type Pack } from './rules';

/** Today's day: days since 1970-01-01 of the player's local date (packs are cut by local date). */
export function today(): number {
  const t = new Date();
  return Math.floor(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) / 864e5);
}
/** The pack a day plays from: the newest (highest seq) covering it. */
export const packFor = (day: number): Pack | undefined =>
  LEXICON.puzzles.filter(p => p.first <= day && day < p.first + p.days).sort((a, b) => b.seq - a.seq)[0];
/** The day's date, YYYY-MM-DD. */
export const dateOf = (day: number) => new Date(day * 864e5).toISOString().slice(0, 10);
/** The puzzle's id: its date and its pack's hash prefix, so two players on different packs see the mismatch. */
export const puzzleId = (day: number, p: Pack) => `${dateOf(day)}·${p.pack.slice(0, 6)}`;

/** What the player did: each turn's score and move (encoded; none: skipped), and each turn's top score. */
export interface Progress { played: { score: number; enc?: number[] }[]; tops: number[] }
export const progress = (id: string) => db.kv.get<Progress>('puzzle:' + id);
export const keep = (id: string, p: Progress) => db.kv.set('puzzle:' + id, p);
/** The day's percentage: its total score over the total of each turn's top (Duplicate's convention: DESIGN §10). */
export const percent = (p: Progress) => Math.round(100 * p.played.reduce((a, x) => a + x.score, 0) / p.tops.reduce((a, b) => a + b, 0));

/** The share string: spoiler-free (no words, no squares), the puzzle id, the day's % and each turn's (DESIGN §10). */
export const shareText = (id: string, p: Progress) =>
  `Rejoinder puzzle ${id}: ${percent(p)}%\n${p.played.map((x, t) => Math.round(100 * x.score / p.tops[t]) + '%').join(' · ')}`;
