//! Moves, their canonical encoding, placement legality, words formed and scoring.
//!
//! Encoding: `0` pass; `1, count` exchange; `2` (across) or `3` (down), row, col, varint n, n tile codes for a place.
use crate::codec::{Reader, Writer};
use crate::layout::{Layout, MAX_DIM};
use crate::lexicon::Lexicon;
use crate::ruleset::Rules;
use crate::tiles::{TileSet, push_number};
use crate::{Error, Result};
use alloc::string::String;
use alloc::vec::Vec;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Move {
    /// Tiles along row `row` (across) or column `col` (down) from (row, col): `tiles[i]` is the tile placed on the
    /// i-th square, 0 where that square already holds one. The span is exactly the main word. A single tile is
    /// across when it has a neighbour across, else down.
    Place { down: bool, row: u8, col: u8, tiles: Vec<u8> },
    /// Return this many tiles to the bag; which ones the move's private part says (the UI hides them from the
    /// opponent; the opponent's referee checks them).
    Exchange { count: u8 },
    Pass,
}

/// A word a placement forms, as the board shows it afterwards.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Word {
    pub down: bool,
    pub row: u8,
    pub col: u8,
    /// Board codes (a designated blank keeps its 0x80 bit).
    pub tiles: Vec<u8>,
    pub score: u32,
}

/// What a placement does: its words (main word first), the full-rack bonus and the total.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Analysis {
    pub words: Vec<Word>,
    pub placed: usize,
    pub bonus: u32,
    pub score: u32,
}

impl Analysis {
    /// The words the lexicon refuses, in the order formed.
    pub fn invalid_words<'a>(&'a self, lexicon: &'a Lexicon) -> impl Iterator<Item = &'a Word> + 'a {
        self.words.iter().filter(|w| !lexicon.accepts(&w.tiles))
    }
}

fn at(layout: &Layout, r: usize, c: usize) -> usize {
    r * layout.cols() as usize + c
}

/// Square (r, c) at offset `i` along the line of a move.
fn step(down: bool, row: usize, col: usize, i: usize) -> (usize, usize) {
    if down { (row + i, col) } else { (row, col + i) }
}

impl Move {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        match self {
            Move::Pass => w.u8(0),
            Move::Exchange { count } => w.u8(1).u8(*count),
            Move::Place { down, row, col, tiles } => w.u8(2 + *down as u8).u8(*row).u8(*col).bytes(tiles),
        };
        w.0
    }

    /// Structure only (the board decides legality); exactly the bytes `encode` produces.
    pub fn decode(bytes: &[u8]) -> Result<Move> {
        let mut r = Reader(bytes);
        let m = match r.u8()? {
            0 => Move::Pass,
            1 => Move::Exchange { count: r.u8()? },
            k @ (2 | 3) => {
                let (row, col) = (r.u8()?, r.u8()?);
                Move::Place { down: k == 3, row, col, tiles: r.bytes(MAX_DIM)?.to_vec() }
            }
            _ => return Err(Error::Malformed),
        };
        r.end()?;
        Ok(m)
    }

    /// The canonical move placing `squares` (row, col, board code) on `board`: one line, no gaps, extended over the
    /// tiles already adjoining it. Legality beyond the shape is left to [`analyze`].
    pub fn from_squares(rules: &Rules, board: &[u8], squares: &[(u8, u8, u8)]) -> Result<Move> {
        let layout = rules.layout();
        let (rows, cols) = (layout.rows() as usize, layout.cols() as usize);
        if board.len() != layout.area() || squares.is_empty() {
            return Err(Error::BadPlacement);
        }
        let occupied = |r: usize, c: usize| r < rows && c < cols && board[at(layout, r, c)] != 0;
        let (r0, c0) = (squares[0].0 as usize, squares[0].1 as usize);
        let down = if squares.len() == 1 {
            let across = c0 > 0 && occupied(r0, c0 - 1) || occupied(r0, c0 + 1);
            if !across && !(r0 > 0 && occupied(r0 - 1, c0) || occupied(r0 + 1, c0)) {
                // a lone tile forms no word: unconnected, or too short for a first play
                return Err(if board.iter().any(|&t| t != 0) { Error::NotConnected } else { Error::BadPlacement });
            }
            !across
        } else if squares.iter().all(|s| s.0 as usize == r0) {
            false
        } else if squares.iter().all(|s| s.1 as usize == c0) {
            true
        } else {
            return Err(Error::BadPlacement);
        };
        // (lane, position along it) of each square
        let pos = |s: &(u8, u8, u8)| if down { s.0 as usize } else { s.1 as usize };
        let lane = if down { c0 } else { r0 };
        let len_line = if down { rows } else { cols };
        let (mut lo, mut hi) = (usize::MAX, 0);
        for s in squares {
            if s.0 as usize >= rows || s.1 as usize >= cols {
                return Err(Error::BadPlacement);
            }
            lo = lo.min(pos(s));
            hi = hi.max(pos(s));
        }
        let occ = |i: usize| if down { occupied(i, lane) } else { occupied(lane, i) };
        while lo > 0 && occ(lo - 1) {
            lo -= 1;
        }
        while hi + 1 < len_line && occ(hi + 1) {
            hi += 1;
        }
        let mut tiles = alloc::vec![0u8; hi - lo + 1];
        let mut seen = alloc::vec![false; hi - lo + 1];
        for s in squares {
            let i = pos(s) - lo;
            if seen[i] {
                return Err(Error::BadPlacement);
            }
            seen[i] = true;
            tiles[i] = s.2;
        }
        if (lo..=hi).any(|i| !seen[i - lo] && !occ(i)) {
            return Err(Error::BadPlacement);
        }
        let (row, col) = if down { (lo, lane) } else { (lane, lo) };
        Ok(Move::Place { down, row: row as u8, col: col as u8, tiles })
    }

    /// GCG-style: "8H WORD" across (row number, column letter), "H8 WORD" down; a square played through shows ".", a
    /// blank its blank label. "-" pass, "-n" exchange of n.
    pub fn notation(&self, tiles: &TileSet) -> String {
        match self {
            Move::Pass => String::from("-"),
            Move::Exchange { count } => {
                let mut s = String::from("-");
                push_number(&mut s, *count as u32);
                s
            }
            Move::Place { down, row, col, tiles: t } => {
                let mut colname = String::new();
                let mut c = *col as usize + 1;
                while c > 0 {
                    c -= 1;
                    colname.insert(0, (b'A' + (c % 26) as u8) as char);
                    c /= 26;
                }
                let mut s = String::new();
                if *down {
                    s.push_str(&colname);
                    push_number(&mut s, *row as u32 + 1);
                } else {
                    push_number(&mut s, *row as u32 + 1);
                    s.push_str(&colname);
                }
                s.push(' ');
                for &code in t {
                    s.push_str(if code == 0 { "." } else { tiles.board_label(code) });
                }
                s
            }
        }
    }

    pub fn placed(&self) -> usize {
        match self {
            Move::Place { tiles, .. } => tiles.iter().filter(|&&t| t != 0).count(),
            _ => 0,
        }
    }
}

/// Checks a placement against the board (shape, squares, tiles of the set, connection, canonical form) and returns
/// its words and score. Does not consult the lexicon or any rack.
pub fn analyze(rules: &Rules, board: &[u8], mv: &Move) -> Result<Analysis> {
    let Move::Place { down, row, col, tiles } = mv else {
        return Err(Error::BadPlacement);
    };
    let (down, row, col) = (*down, *row as usize, *col as usize);
    let layout = rules.layout();
    let set = rules.tiles();
    let (rows, cols) = (layout.rows() as usize, layout.cols() as usize);
    if board.len() != layout.area() {
        return Err(Error::BadPlacement);
    }
    let n = tiles.len();
    let (end_r, end_c) = step(down, row, col, n.saturating_sub(1));
    if n < 2 || end_r >= rows || end_c >= cols {
        return Err(Error::BadPlacement);
    }
    let occupied = |r: usize, c: usize| r < rows && c < cols && board[at(layout, r, c)] != 0;
    let before = if down { row > 0 && occupied(row - 1, col) } else { col > 0 && occupied(row, col - 1) };
    let (after_r, after_c) = step(down, row, col, n);
    if before || occupied(after_r, after_c) {
        return Err(Error::BadPlacement);
    }
    let empty_board = board.iter().all(|&t| t == 0);
    let mut placed = 0;
    let mut touches = false;
    let mut covers_star = false;
    for (i, &code) in tiles.iter().enumerate() {
        let (r, c) = step(down, row, col, i);
        if (r as u8, c as u8) == layout.star() {
            covers_star = true;
        }
        if code == 0 {
            if !occupied(r, c) {
                return Err(Error::BadPlacement);
            }
            touches = true;
            continue;
        }
        if occupied(r, c) || layout.premium(r as u8, c as u8).punctured() {
            return Err(Error::BadPlacement);
        }
        if !set.is_board_tile(code) {
            return Err(Error::BadTile);
        }
        placed += 1;
        let side = if down {
            (c > 0 && occupied(r, c - 1)) || occupied(r, c + 1)
        } else {
            (r > 0 && occupied(r - 1, c)) || occupied(r + 1, c)
        };
        touches |= side;
    }
    if placed == 0 {
        return Err(Error::BadPlacement);
    }
    if if empty_board { !covers_star } else { !touches } {
        return Err(Error::NotConnected);
    }
    if placed == 1 && down {
        // a single tile with a neighbour across is written across
        let i = tiles.iter().position(|&t| t != 0).unwrap_or(0);
        let (r, c) = step(down, row, col, i);
        if (c > 0 && occupied(r, c - 1)) || occupied(r, c + 1) {
            return Err(Error::BadPlacement);
        }
    }
    let mut words = Vec::new();
    let placed_at = |r: usize, c: usize| -> Option<u8> {
        let i = if down { r.checked_sub(row)? } else { c.checked_sub(col)? };
        let same_line = if down { c == col } else { r == row };
        tiles.get(i).copied().filter(|&t| t != 0 && same_line)
    };
    // a word through (r, c) along `wdown`, from its first square
    let word_at = |wdown: bool, r: usize, c: usize| -> Word {
        let (mut r0, mut c0) = (r, c);
        let filled = |r: usize, c: usize| occupied(r, c) || placed_at(r, c).is_some();
        while if wdown { r0 > 0 && filled(r0 - 1, c0) } else { c0 > 0 && filled(r0, c0 - 1) } {
            if wdown { r0 -= 1 } else { c0 -= 1 }
        }
        let (mut wt, mut sum, mut mult) = (Vec::new(), 0u32, 1u32);
        let (mut rr, mut cc) = (r0, c0);
        while rr < rows && cc < cols && filled(rr, cc) {
            match placed_at(rr, cc) {
                Some(code) => {
                    let p = layout.premium(rr as u8, cc as u8);
                    sum = sum.saturating_add(set.score(code) * p.letter as u32);
                    mult = mult.saturating_mul(p.word as u32);
                    wt.push(code);
                }
                None => {
                    let code = board[at(layout, rr, cc)];
                    sum = sum.saturating_add(set.score(code));
                    wt.push(code);
                }
            }
            if wdown { rr += 1 } else { cc += 1 }
        }
        Word { down: wdown, row: r0 as u8, col: c0 as u8, tiles: wt, score: sum.saturating_mul(mult) }
    };
    words.push(word_at(down, row, col));
    for (i, &code) in tiles.iter().enumerate() {
        if code != 0 {
            let (r, c) = step(down, row, col, i);
            let w = word_at(!down, r, c);
            if w.tiles.len() >= 2 {
                words.push(w);
            }
        }
    }
    let bonus = if placed == rules.rack_size() as usize { rules.ruleset().bingo_bonus as u32 } else { 0 };
    let score = words.iter().fold(bonus, |a, w| a.saturating_add(w.score));
    Ok(Analysis { words, placed, bonus, score })
}

/// The live preview of tiles being placed (DESIGN §8): the canonical move for `squares` (row, col, board code), its
/// words and score, and which words the lexicon refuses (parallel to `words`).
pub fn preview(rules: &Rules, lexicon: &Lexicon, board: &[u8], squares: &[(u8, u8, u8)]) -> Result<(Move, Analysis, Vec<bool>)> {
    let mv = Move::from_squares(rules, board, squares)?;
    let a = analyze(rules, board, &mv)?;
    let valid = a.words.iter().map(|w| lexicon.accepts(&w.tiles)).collect();
    Ok((mv, a, valid))
}
