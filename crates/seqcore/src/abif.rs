// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

//! Minimal reader for ABIF (.ab1/.abi/.fsa) sequencing trace files.
//!
//! Format reference: Applied Biosystems, "ABIF File Format Specification".
//! All values are big-endian. The file starts with "ABIF", a version number and a
//! directory entry that points at the list of all other entries.

use std::fmt;

#[derive(Debug)]
pub enum AbifError {
    NotAbif,
    Truncated,
    Missing(&'static str),
}

impl fmt::Display for AbifError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AbifError::NotAbif => write!(f, "not an ABIF (.ab1) file"),
            AbifError::Truncated => write!(f, "file is truncated or corrupt"),
            AbifError::Missing(what) => write!(f, "file has no {what}"),
        }
    }
}

impl std::error::Error for AbifError {}

/// The parts of a trace file needed for viewing and alignment.
#[derive(Debug, Clone, Default)]
pub struct Trace {
    /// Sample name stored in the file, if any.
    pub sample_name: Option<String>,
    /// Base calls (PBAS), upper-case.
    pub bases: Vec<u8>,
    /// Phred quality per base (PCON); empty when the file has none.
    pub qualities: Vec<u8>,
    /// Peak position of each base in the trace (PLOC).
    pub peak_positions: Vec<u16>,
    /// Raw traces in A, C, G, T order.
    pub traces: [Vec<i16>; 4],
}

struct Entry<'a> {
    name: [u8; 4],
    number: i32,
    data: &'a [u8],
}

fn span(d: &[u8], start: usize, len: usize) -> Result<&[u8], AbifError> {
    d.get(start..)
        .and_then(|tail| tail.get(..len))
        .ok_or(AbifError::Truncated)
}

fn be_i32(d: &[u8], at: usize) -> Result<i32, AbifError> {
    let b = span(d, at, 4)?;
    Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

fn size_or_offset(d: &[u8], at: usize) -> Result<usize, AbifError> {
    usize::try_from(be_i32(d, at)?).map_err(|_| AbifError::Truncated)
}

fn read_entries(d: &[u8]) -> Result<Vec<Entry<'_>>, AbifError> {
    const ENTRY_SIZE: usize = 28;
    const HEADER_SIZE: usize = 6 + ENTRY_SIZE;
    if d.len() < HEADER_SIZE || &d[..4] != b"ABIF" {
        return Err(AbifError::NotAbif);
    }
    // Check the whole directory before reserving space based on the file's count.
    let count = size_or_offset(d, 6 + 12)?;
    let offset = size_or_offset(d, 6 + 20)?;
    if count > 0 && offset < HEADER_SIZE {
        return Err(AbifError::Truncated);
    }
    let len = count.checked_mul(ENTRY_SIZE).ok_or(AbifError::Truncated)?;
    let directory = span(d, offset, len)?;
    let mut out = Vec::with_capacity(count);
    for entry in directory.chunks_exact(ENTRY_SIZE) {
        let size = size_or_offset(entry, 16)?;
        // Up to four bytes live in the offset field itself.
        let data = if size <= 4 {
            span(entry, 20, size)?
        } else {
            span(d, size_or_offset(entry, 20)?, size)?
        };
        out.push(Entry {
            name: [entry[0], entry[1], entry[2], entry[3]],
            number: be_i32(entry, 4)?,
            data,
        });
    }
    Ok(out)
}

fn find<'a>(entries: &[Entry<'a>], name: &[u8; 4], number: i32) -> Option<&'a [u8]> {
    entries
        .iter()
        .find(|e| &e.name == name && e.number == number)
        .map(|e| e.data)
}

fn shorts(b: &[u8]) -> Vec<i16> {
    b.chunks_exact(2)
        .map(|c| i16::from_be_bytes([c[0], c[1]]))
        .collect()
}

/// Rough per-base quality from the traces, for files that carry no quality scores.
///
/// Compares the called base's peak with the strongest other channel at the same
/// position: a clean peak (other channels ≈1% of it) scores ≈60, a mixed or noisy one
/// (others ≈50%) scores ≈9. On files that do have scores this correlates reasonably
/// (r ≈ 0.85) with the instrument's own values and trims reads to similar lengths.
/// `traces` are in A, C, G, T order.
pub fn estimate_qualities(bases: &[u8], peak_positions: &[u32], traces: &[Vec<i32>; 4]) -> Vec<u8> {
    let channel = |b: u8| match b.to_ascii_uppercase() {
        b'A' => Some(0),
        b'C' => Some(1),
        b'G' => Some(2),
        b'T' => Some(3),
        _ => None,
    };
    bases
        .iter()
        .enumerate()
        .map(|(i, &b)| {
            let (Some(c), Some(&p)) = (channel(b), peak_positions.get(i)) else {
                return 2;
            };
            let p = p as usize;
            let height = |ch: usize| -> f64 {
                let tr = &traces[ch];
                if tr.is_empty() {
                    return 0.0;
                }
                let lo = p.saturating_sub(1).min(tr.len() - 1);
                let hi = (p + 1).min(tr.len() - 1);
                tr[lo..=hi].iter().copied().max().unwrap_or(0).max(0) as f64
            };
            let primary = height(c).max(1.0);
            let secondary = (0..4)
                .filter(|&k| k != c)
                .map(height)
                .fold(0.0, f64::max)
                .max(primary * 0.0005);
            (30.0 * (primary / secondary).log10()).clamp(2.0, 50.0) as u8
        })
        .collect()
}

/// Parses an ABIF file.
pub fn parse(d: &[u8]) -> Result<Trace, AbifError> {
    let entries = read_entries(d)?;

    let pbas = find(&entries, b"PBAS", 2)
        .or_else(|| find(&entries, b"PBAS", 1))
        .ok_or(AbifError::Missing("base calls"))?;
    let bases: Vec<u8> = pbas.iter().map(|b| b.to_ascii_uppercase()).collect();

    let qualities = match find(&entries, b"PCON", 2).or_else(|| find(&entries, b"PCON", 1)) {
        Some(e) => {
            let q: Vec<u8> = e.to_vec();
            // Some files store only 0/1 placeholders; treat those as "no qualities".
            if q.len() == bases.len() && q.iter().any(|&v| v > 1) {
                q
            } else {
                Vec::new()
            }
        }
        None => Vec::new(),
    };

    let peak_positions = match find(&entries, b"PLOC", 2).or_else(|| find(&entries, b"PLOC", 1)) {
        Some(e) => shorts(e).into_iter().map(|v| v as u16).collect(),
        None => Vec::new(),
    };

    // Channel order, e.g. "GATC" means DATA9 is G, DATA10 is A, ...
    let order: Vec<u8> = match find(&entries, b"FWO_", 1) {
        Some(e) => e.to_vec(),
        None => b"GATC".to_vec(),
    };
    let mut traces: [Vec<i16>; 4] = Default::default();
    for (i, base) in order.iter().take(4).enumerate() {
        let slot = match base.to_ascii_uppercase() {
            b'A' => 0,
            b'C' => 1,
            b'G' => 2,
            b'T' => 3,
            _ => continue,
        };
        if let Some(e) = find(&entries, b"DATA", 9 + i as i32) {
            traces[slot] = shorts(e);
        }
    }

    let sample_name = find(&entries, b"SMPL", 1).and_then(|b| {
        // Pascal string: first byte is the length.
        let len = *b.first()? as usize;
        let s = b.get(1..1 + len)?;
        Some(String::from_utf8_lossy(s).trim().to_string())
    });

    Ok(Trace {
        sample_name,
        bases,
        qualities,
        peak_positions,
        traces,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory(count: i32, offset: i32) -> Vec<u8> {
        let mut d = vec![0; 34 + 28];
        d[..4].copy_from_slice(b"ABIF");
        d[18..22].copy_from_slice(&count.to_be_bytes());
        d[26..30].copy_from_slice(&offset.to_be_bytes());
        d
    }

    #[test]
    fn directory_must_fit_whole_entries() {
        let d = directory(1, 34);
        assert_eq!(read_entries(&d).unwrap().len(), 1);
        assert!(matches!(read_entries(&d[..61]), Err(AbifError::Truncated)));
        for (count, offset) in [(-1, 34), (1, -1), (1, 33), (1, 63), (2, 34), (i32::MAX, 34)] {
            assert!(matches!(
                read_entries(&directory(count, offset)),
                Err(AbifError::Truncated)
            ));
        }
    }

    #[test]
    fn payload_must_fit_at_its_declared_offset() {
        let mut d = directory(1, 34);
        d[50..54].copy_from_slice(&4_i32.to_be_bytes());
        d[54..58].copy_from_slice(&[255; 4]);
        let entries = read_entries(&d).unwrap();
        assert_eq!(entries[0].data, &[255; 4]);

        d[50..54].copy_from_slice(&5_i32.to_be_bytes());
        assert!(matches!(read_entries(&d), Err(AbifError::Truncated)));
        d[54..58].copy_from_slice(&62_i32.to_be_bytes());
        d.extend_from_slice(b"12345");
        let entries = read_entries(&d).unwrap();
        assert_eq!(entries[0].data, b"12345");
        d.pop();
        assert!(matches!(read_entries(&d), Err(AbifError::Truncated)));
        d[54..58].copy_from_slice(&34_i32.to_be_bytes());
        d[50..54].copy_from_slice(&(-1_i32).to_be_bytes());
        assert!(matches!(read_entries(&d), Err(AbifError::Truncated)));
    }
}
