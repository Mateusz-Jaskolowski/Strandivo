// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// U is T for DNA analysis. Keep the file's letters for display and saving.
// Neither conversion filters out positions or resolves ambiguous bases.
export function asDna(s: string): string {
  return s.replace(/U/g, "T").replace(/u/g, "t");
}

export function dnaUpper(s: string): string {
  const upper = s.toUpperCase();
  return upper.includes("U") ? upper.replaceAll("U", "T") : upper;
}

const COMPLEMENT: Record<string, string> = {
  A: "T", T: "A", G: "C", C: "G", U: "A", R: "Y", Y: "R", S: "S", W: "W", K: "M", M: "K", B: "V", V: "B", D: "H", H: "D", N: "N",
  a: "t", t: "a", g: "c", c: "g", u: "a", r: "y", y: "r", s: "s", w: "w", k: "m", m: "k", b: "v", v: "b", d: "h", h: "d", n: "n"
};

/** A single base call. Unknown calls become N, whereas text edits keep gaps and punctuation. */
export function complementBase(b: string): string {
  return COMPLEMENT[b] ?? (b === b.toUpperCase() ? "N" : "n");
}

export function complement(s: string): string {
  let out = "";
  for (const c of s) out += COMPLEMENT[c] ?? c;
  return out;
}

export function reverseComplement(s: string): string {
  let out = "";
  for (let i = s.length - 1; i >= 0; i--) out += COMPLEMENT[s[i]] ?? s[i];
  return out;
}
