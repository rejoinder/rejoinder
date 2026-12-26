//! A board in wolges' board format, canonical form only: "star ROW COL\n" then one "|…|\n" line per row, each square
//! one of `~` 4W, `=` 3W, `-` 2W, `^` 4L, `"` 3L, `'` 2L, space plain, `#` punctured.
use crate::tiles::{number, push_number};
use crate::{Error, Result};
use alloc::string::String;
use alloc::vec::Vec;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Premium {
    pub word: u8,
    pub letter: u8,
}

impl Premium {
    pub fn punctured(self) -> bool {
        self.word == 0
    }
}

const SQUARES: [(char, Premium); 8] = [
    ('~', Premium { word: 4, letter: 1 }),
    ('=', Premium { word: 3, letter: 1 }),
    ('-', Premium { word: 2, letter: 1 }),
    ('^', Premium { word: 1, letter: 4 }),
    ('"', Premium { word: 1, letter: 3 }),
    ('\'', Premium { word: 1, letter: 2 }),
    (' ', Premium { word: 1, letter: 1 }),
    ('#', Premium { word: 0, letter: 0 }),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    rows: u8,
    cols: u8,
    star: (u8, u8),
    squares: Vec<Premium>,
}

/// A side's most squares (DESIGN §11 rejects a big board), so also the most tiles Move::decode takes: the referee's v1
/// event decode and, with no board check of its own, its board bound rest on it (it asserts MAX_DIM == MAX_BOARD).
pub const MAX_DIM: usize = 15;
/// wolges' movegen panics (movegen.rs, `binary_search(..).unwrap()` on the aggregated word multipliers) on some
/// boards with a side below this.
pub const MIN_DIM: usize = 8;

impl Layout {
    pub fn parse(text: &str) -> Result<Layout> {
        let body = text.strip_suffix('\n').ok_or(Error::Malformed)?;
        let mut lines = body.split('\n');
        let star = lines.next().and_then(|l| l.strip_prefix("star ")).ok_or(Error::Malformed)?;
        let (r, c) = star.split_once(' ').ok_or(Error::Malformed)?;
        let star = (number(r, 255)? as usize, number(c, 255)? as usize);
        let mut squares = Vec::new();
        let mut rows = 0;
        let mut cols = None;
        for line in lines {
            let grid = line.strip_prefix('|').and_then(|l| l.strip_suffix('|')).ok_or(Error::Malformed)?;
            let mut n = 0;
            for ch in grid.chars() {
                squares.push(SQUARES.iter().find(|s| s.0 == ch).ok_or(Error::Malformed)?.1);
                n += 1;
            }
            if *cols.get_or_insert(n) != n {
                return Err(Error::Malformed);
            }
            rows += 1;
        }
        let cols = cols.unwrap_or(0);
        if !(MIN_DIM..=MAX_DIM).contains(&rows) || !(MIN_DIM..=MAX_DIM).contains(&cols) || star.0 >= rows || star.1 >= cols {
            return Err(Error::BadRuleset);
        }
        let layout = Layout { rows: rows as u8, cols: cols as u8, star: (star.0 as u8, star.1 as u8), squares };
        if layout.premium(layout.star.0, layout.star.1).punctured() {
            return Err(Error::BadRuleset);
        }
        if layout.text() != text {
            return Err(Error::Malformed);
        }
        Ok(layout)
    }

    pub fn text(&self) -> String {
        let mut s = String::from("star ");
        push_number(&mut s, self.star.0 as u32);
        s.push(' ');
        push_number(&mut s, self.star.1 as u32);
        s.push('\n');
        for row in self.squares.chunks(self.cols as usize) {
            s.push('|');
            for p in row {
                s.push(SQUARES.iter().find(|q| q.1 == *p).map_or('?', |q| q.0));
            }
            s.push_str("|\n");
        }
        s
    }

    pub fn rows(&self) -> u8 {
        self.rows
    }
    pub fn cols(&self) -> u8 {
        self.cols
    }
    pub fn star(&self) -> (u8, u8) {
        self.star
    }
    pub fn area(&self) -> usize {
        self.rows as usize * self.cols as usize
    }
    /// Callers pass in-range coordinates; out of range reads as punctured.
    pub fn premium(&self, row: u8, col: u8) -> Premium {
        if row < self.rows && col < self.cols {
            self.squares[row as usize * self.cols as usize + col as usize]
        } else {
            Premium { word: 0, letter: 0 }
        }
    }
}
