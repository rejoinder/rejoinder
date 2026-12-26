//! The words a game accepts, in either form a `LexiconId` names (DESIGN §3).
//! - The word graph (`LexiconForm::Dawg`, what lexicons ship as): a DAWG pinned by the SHA-256 of its bytes, its
//!   structure checked on load (every arc in range, the last node ending its sibling run); words are checked by
//!   walking it, siblings scanned linearly (wolges' `--reordered` keeps them out of tile order), the walk total on any
//!   bytes (a node past the end reads as an empty end of its run), so an unchecked graph is safe too (graph_unpinned).
//! - The canonical word list (`LexiconForm::List`): UTF-8, one word per line, each line ending in "\n", words of
//!   2..=64 tiles spelled in tile labels, strictly ascending by tile sequence, pinned by the SHA-256 of its text and
//!   bisected in place.
//! Either way a word is 2..=MAX_WORD letters. Movegen's graph is each client's own build of the same words
//! (`build_kwg`, feature `wolges`).
use crate::tiles::TileSet;
use crate::{Error, Result};
use alloc::borrow::Cow;
use alloc::vec::Vec;
use sha2::{Digest, Sha256};

pub const MAX_WORD: usize = 64;

/// The most words `Lexicon::words` enumerates from a graph (a crafted graph can encode astronomically many).
pub const MAX_WORDS: usize = 1_000_000;

/// The most letters those words may hold together (bounding the memory a crafted graph can take).
pub const MAX_LETTERS: usize = 16_000_000;

#[derive(Clone, Debug)]
pub struct Lexicon<'a> {
    text: Cow<'a, [u8]>,
    /// Each letter's label and code, longest label first (so a multi-character label wins over its prefix); empty for
    /// a graph.
    labels: Vec<(Vec<u8>, u8)>,
    /// Whether `text` is a word graph rather than a list.
    graph: bool,
}

impl<'a> Lexicon<'a> {
    /// The lexicon a ruleset names, from its bytes in the named form (pinned by its hash).
    pub fn of(bytes: impl Into<Cow<'a, [u8]>>, rules: &crate::Rules) -> Result<Lexicon<'a>> {
        let id = &rules.ruleset().lexicon;
        match id.form {
            crate::LexiconForm::Dawg => Lexicon::graph(bytes, rules.tiles(), &id.hash),
            crate::LexiconForm::List => Lexicon::pinned(bytes, rules.tiles(), &id.hash),
        }
    }

    /// The lexicon of a word graph whose SHA-256 is `expected`, its structure checked (see the module doc).
    pub fn graph(bytes: impl Into<Cow<'a, [u8]>>, tiles: &TileSet, expected: &[u8; 32]) -> Result<Lexicon<'a>> {
        let bytes = bytes.into();
        if word_list_hash(&bytes) != *expected {
            return Err(Error::BadLexicon);
        }
        let n = bytes.len() / 4;
        let node = |p: usize| u32::from_le_bytes([bytes[4 * p], bytes[4 * p + 1], bytes[4 * p + 2], bytes[4 * p + 3]]);
        if bytes.len() % 4 != 0 || n < 1 || node(n - 1) & END == 0 {
            return Err(Error::BadLexicon);
        }
        // every arc in range; past node 0 (the root's pointer) every letter a real one and none twice in its run, so a
        // walk and an enumeration read the same words
        let mut seen = 0u64;
        for p in 0..n {
            let (v, t) = (node(p), node(p) >> 24);
            if (v & ARC) as usize >= n || (p > 0 && (t == 0 || t >= tiles.len() as u32 || t >= 64 || seen >> t & 1 == 1)) {
                return Err(Error::BadLexicon);
            }
            seen = if v & END != 0 || p == 0 { 0 } else { seen | 1 << t };
        }
        Lexicon::graph_unpinned(bytes, tiles)
    }

    /// A word graph taken as it is (pin it some other way: the referee hashes its resident graph once, not on every
    /// call). Lookups are total on any bytes — a node past the end reads as an empty end of its run — so every client
    /// holding the same bytes judges alike and none panics; `graph` checks the structure besides.
    pub fn graph_unpinned(bytes: impl Into<Cow<'a, [u8]>>, _tiles: &TileSet) -> Result<Lexicon<'a>> {
        Ok(Lexicon { text: bytes.into(), labels: Vec::new(), graph: true })
    }

    /// Node `p`, or past the end an empty node ending its run (no tile, no word, no arc).
    fn node(&self, p: usize) -> u32 {
        self.text.get(4 * p..4 * p + 4).map_or(END, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    /// The node spelling `t` among the siblings from `p` (0: none).
    fn sibling(&self, mut p: usize, t: u8) -> usize {
        if p == 0 {
            return 0;
        }
        loop {
            let v = self.node(p);
            if (v >> 24) as u8 == t {
                return p;
            }
            if v & END != 0 {
                return 0;
            }
            p += 1;
        }
    }
    /// The lexicon of a word list whose SHA-256 is `expected`. Only the hash is checked: every client holding the
    /// pinned bytes judges alike whatever their form.
    pub fn pinned(text: impl Into<Cow<'a, [u8]>>, tiles: &TileSet, expected: &[u8; 32]) -> Result<Lexicon<'a>> {
        let text = text.into();
        if word_list_hash(&text) != *expected {
            return Err(Error::BadLexicon);
        }
        Ok(Lexicon::unpinned(text, tiles))
    }

    /// A word list taken as it is (pin it some other way before it decides anything shared).
    pub fn unpinned(text: impl Into<Cow<'a, [u8]>>, tiles: &TileSet) -> Lexicon<'a> {
        // longest first; an insertion by length keeps a general sort out of the referee
        let mut labels: Vec<(Vec<u8>, u8)> = Vec::new();
        for t in 1..tiles.len() {
            let l = tiles.board_label(t).as_bytes().to_vec();
            let at = labels.iter().position(|(m, _)| m.len() < l.len()).unwrap_or(labels.len());
            labels.insert(at, (l, t));
        }
        Lexicon { text: text.into(), labels, graph: false }
    }

    /// The tile codes one line spells, or None if it doesn't.
    fn spell(&self, mut line: &[u8], out: &mut Vec<u8>) -> Option<()> {
        out.clear();
        while !line.is_empty() {
            let (l, t) = self.labels.iter().find(|(l, _)| line.starts_with(l))?;
            out.push(*t);
            line = &line[l.len()..];
        }
        Some(())
    }

    /// Whether `word` (letters 1..n; a blank's designation bit is ignored) is in the lexicon.
    pub fn accepts(&self, word: &[u8]) -> bool {
        let word: Vec<u8> = word.iter().map(|&t| t & 0x7f).collect();
        if !(2..=MAX_WORD).contains(&word.len()) {
            return false;
        }
        if self.graph {
            let mut p = (self.node(0) & ARC) as usize;
            for (i, &t) in word.iter().enumerate() {
                p = self.sibling(p, t);
                if p == 0 {
                    return false;
                }
                if i + 1 == word.len() {
                    return self.node(p) & ACCEPTS != 0;
                }
                p = (self.node(p) & ARC) as usize;
            }
            return false;
        }
        let t = &self.text[..];
        let mut w = Vec::with_capacity(MAX_WORD);
        let (mut lo, mut hi) = (0usize, t.len());
        // lo is a line start, and the word, if there, is on a line starting in [lo, hi)
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let start = t[lo..mid].iter().rposition(|&c| c == b'\n').map_or(lo, |i| lo + i + 1);
            let end = t[start..].iter().position(|&c| c == b'\n').map_or(t.len(), |i| start + i);
            if self.spell(&t[start..end], &mut w).is_none() {
                return false;
            }
            match w.as_slice().cmp(&word) {
                core::cmp::Ordering::Equal => return true,
                core::cmp::Ordering::Less => lo = end + 1,
                core::cmp::Ordering::Greater => hi = start,
            }
        }
        false
    }

    /// Every word as tile codes, ascending; a list's canonical form is checked, a graph's words bounded (2..=MAX_WORD
    /// letters, at most MAX_WORDS of them holding MAX_LETTERS, none twice).
    pub fn words(&self) -> Result<Vec<Vec<u8>>> {
        if self.graph {
            let mut words = Vec::new();
            let mut word = Vec::with_capacity(MAX_WORD);
            // a crafted graph can also spell astronomically many non-words: the walk is bounded too
            let (mut steps, mut letters) = (16 * MAX_WORDS, MAX_LETTERS);
            self.walk((self.node(0) & ARC) as usize, &mut word, &mut words, &mut steps, &mut letters)?;
            words.sort_unstable();
            if words.windows(2).any(|w| w[0] == w[1]) {
                return Err(Error::BadLexicon);
            }
            return Ok(words);
        }
        let t = &self.text[..];
        let body = match t.strip_suffix(b"\n") {
            Some(b) => b,
            None if t.is_empty() => return Ok(Vec::new()),
            None => return Err(Error::Malformed),
        };
        core::str::from_utf8(t).map_err(|_| Error::Malformed)?;
        let mut words: Vec<Vec<u8>> = Vec::new();
        let mut w = Vec::new();
        for line in body.split(|&c| c == b'\n') {
            self.spell(line, &mut w).ok_or(Error::Malformed)?;
            if !(2..=MAX_WORD).contains(&w.len()) || words.last().is_some_and(|p| *p >= w) {
                return Err(Error::Malformed);
            }
            words.push(w.clone());
        }
        Ok(words)
    }
}

impl Lexicon<'_> {
    fn walk(&self, mut p: usize, word: &mut Vec<u8>, out: &mut Vec<Vec<u8>>, steps: &mut usize, letters: &mut usize) -> Result<()> {
        if p == 0 {
            return Ok(());
        }
        // each letter once per run, a real one (so on any bytes `words` lists exactly the words `accepts` takes: a
        // repeated letter's second node is unreachable by a walk)
        let mut seen = 0u64;
        loop {
            *steps = steps.checked_sub(1).ok_or(Error::BadLexicon)?;
            let v = self.node(p);
            let t = v >> 24;
            if t == 0 || t >= 64 || seen >> t & 1 == 1 {
                return Err(Error::BadLexicon);
            }
            seen |= 1 << t;
            word.push(t as u8);
            if v & ACCEPTS != 0 {
                *letters = letters.checked_sub(word.len()).ok_or(Error::BadLexicon)?;
                if word.len() < 2 || out.len() == MAX_WORDS {
                    return Err(Error::BadLexicon);
                }
                out.push(word.clone());
            }
            if v & ARC != 0 {
                if word.len() == MAX_WORD {
                    return Err(Error::BadLexicon);
                }
                self.walk((v & ARC) as usize, word, out, steps, letters)?;
            }
            word.pop();
            if v & END != 0 {
                return Ok(());
            }
            p += 1;
        }
    }
}

const ACCEPTS: u32 = 1 << 23;
const END: u32 = 1 << 22;
const ARC: u32 = (1 << 22) - 1;

/// The lexicon hash of a word list or graph: SHA-256 of its bytes.
pub fn word_list_hash(text: &[u8]) -> [u8; 32] {
    Sha256::digest(text).into()
}
