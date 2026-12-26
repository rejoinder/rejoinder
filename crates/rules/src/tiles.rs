//! A tile set in wolges' alphabet format, canonical form only: one line per tile, tab-separated
//! `label  blank-label  count  score  vowel(0|1)  0  0` ending in "\n" (no aliases), the blank first.
use crate::{Error, Result};
use alloc::string::{String, ToString};
use alloc::vec::Vec;

/// Appends `v` in decimal (core::fmt would add ~10 KB to the referee for this).
pub(crate) fn push_number(s: &mut String, v: u32) {
    if v >= 10 {
        push_number(s, v / 10);
    }
    s.push((b'0' + (v % 10) as u8) as char);
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tile {
    pub label: String,
    pub blank_label: String,
    pub count: u8,
    pub score: u8,
    pub vowel: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TileSet {
    tiles: Vec<Tile>,
    total: u16,
}

pub(crate) fn number(s: &str, max: u32) -> Result<u32> {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 5 || (b.len() > 1 && b[0] == b'0') || !b.iter().all(u8::is_ascii_digit) {
        return Err(Error::Malformed);
    }
    let v = b.iter().fold(0u32, |v, &d| v * 10 + (d - b'0') as u32);
    if v > max { Err(Error::Malformed) } else { Ok(v) }
}

fn label(s: &str) -> Result<String> {
    if s.is_empty() || s.len() > 16 || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(Error::Malformed);
    }
    Ok(s.to_string())
}

impl TileSet {
    pub fn parse(text: &str) -> Result<TileSet> {
        let body = text.strip_suffix('\n').ok_or(Error::Malformed)?;
        let mut tiles = Vec::new();
        for line in body.split('\n') {
            let f: Vec<&str> = line.split('\t').collect();
            if f.len() != 7 || f[5] != "0" || f[6] != "0" {
                return Err(Error::Malformed);
            }
            tiles.push(Tile {
                label: label(f[0])?,
                blank_label: label(f[1])?,
                count: number(f[2], 255)? as u8,
                score: number(f[3], 32)? as u8,
                vowel: number(f[4], 1)? == 1,
            });
        }
        if !(2..=64).contains(&tiles.len()) || tiles[0].vowel || tiles[0].blank_label != tiles[0].label {
            return Err(Error::BadRuleset);
        }
        // every label a player can see names one tile
        let mut names: Vec<&str> = tiles.iter().map(|t| t.label.as_str()).collect();
        names.extend(tiles[1..].iter().map(|t| t.blank_label.as_str()));
        if names.iter().enumerate().any(|(i, a)| names[..i].contains(a)) {
            return Err(Error::BadRuleset);
        }
        let total = tiles.iter().map(|t| t.count as u16).sum();
        let set = TileSet { tiles, total };
        if set.text() != text {
            return Err(Error::Malformed);
        }
        Ok(set)
    }

    pub fn text(&self) -> String {
        let mut s = String::new();
        for t in &self.tiles {
            for part in [&t.label[..], &t.blank_label] {
                s.push_str(part);
                s.push('\t');
            }
            for v in [t.count as u32, t.score as u32, t.vowel as u32, 0] {
                push_number(&mut s, v);
                s.push('\t');
            }
            s.push_str("0\n");
        }
        s
    }

    /// Kinds of tile, the blank included; letters are 1..len().
    pub fn len(&self) -> u8 {
        self.tiles.len() as u8
    }

    pub fn tiles(&self) -> &[Tile] {
        &self.tiles
    }

    pub fn total(&self) -> u16 {
        self.total
    }

    pub fn is_letter(&self, t: u8) -> bool {
        t >= 1 && t < self.len()
    }

    /// A rack code (0 = blank) of this set.
    pub fn is_rack_tile(&self, t: u8) -> bool {
        t < self.len()
    }

    /// A placed tile: a letter, or a blank designated as one.
    pub fn is_board_tile(&self, code: u8) -> bool {
        self.is_letter(code & 0x7f)
    }

    /// The rack tile a placed tile came from.
    pub fn rack_tile(code: u8) -> u8 {
        if code & 0x80 != 0 { 0 } else { code }
    }

    /// The letter a placed tile stands for.
    pub fn letter(code: u8) -> u8 {
        code & 0x7f
    }

    /// Face value of a placed tile or rack tile (a blank scores the blank's value). Codes must be valid.
    pub fn score(&self, code: u8) -> u32 {
        self.tiles.get(Self::rack_tile(code) as usize).map_or(0, |t| t.score as u32)
    }

    /// The label a player sees for a placed tile (a designated blank shows its blank label).
    pub fn board_label(&self, code: u8) -> &str {
        let t = self.tiles.get(Self::letter(code) as usize);
        match t {
            Some(t) if code & 0x80 != 0 => &t.blank_label,
            Some(t) => &t.label,
            None => "",
        }
    }

    /// Count of each rack tile in the full set.
    pub fn counts(&self) -> Vec<u8> {
        self.tiles.iter().map(|t| t.count).collect()
    }

    /// The deck: tile index i (0..total) is the i-th tile when the set is listed code by code, so `deck()[i]` is its
    /// rack code. The deal's public index → letter map.
    pub fn deck(&self) -> Vec<u8> {
        let mut d = Vec::with_capacity(self.total as usize);
        for (code, t) in self.tiles.iter().enumerate() {
            d.extend(core::iter::repeat_n(code as u8, t.count as usize));
        }
        d
    }
}
