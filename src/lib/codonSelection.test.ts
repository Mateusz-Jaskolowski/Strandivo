// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { DocStore } from "../doc/store.ts";
import { codonRanges, pickCodons, selectedAminoAcidCount, type CodonRef } from "./codonSelection.ts";
import { useAmberSuppression } from "./genetics.ts";
import type { SeqData, SeqFeature } from "./seqdata.ts";

const ref = (index: number, feature = "cds"): CodonRef => ({ feature, index });
const data = (over: Partial<SeqFeature> = {}): SeqData => ({
  name: "test", description: "", sequence: "ATGGCTAAACCC".repeat(10), circular: true, primers: [], sources: [],
  features: [{ id: "cds", name: "CDS", type: "CDS", start: 12, end: 41, strand: 1, notes: {}, raw: {}, ...over }]
});
const picks = (index: number) => pickCodons(undefined, ref(index), false, false);

test("dragging includes both complete end codons, in either direction", () => {
  for (const [from, to] of [[2, 5], [5, 2]]) {
    const selected = pickCodons(undefined, ref(to), false, false, ref(from));
    assert.deepEqual(selected.picks.map(p => p.index), [2, 3, 4, 5]);
    assert.deepEqual(codonRanges(data(), selected), [{ start: 15, end: 26 }]);
    assert.deepEqual(selected.anchor, ref(from));
  }
});

test("reverse-strand drags follow residue numbers rather than genomic direction", () => {
  assert.deepEqual(codonRanges(data({ strand: -1 }), pickCodons(undefined, ref(5), false, false, ref(2))), [{ start: 27, end: 38 }]);
});

test("additive clicks toggle separate codons without selecting their gaps", () => {
  let selected = pickCodons(picks(2), ref(5), true, false);
  assert.deepEqual(codonRanges(data(), selected), [{ start: 15, end: 17 }, { start: 24, end: 26 }]);
  assert.deepEqual(selected.anchor, ref(5));
  selected = pickCodons(selected, ref(2), true, false);
  assert.deepEqual(selected.picks, [ref(5)]);
  selected = pickCodons(selected, ref(5), true, false);
  assert.deepEqual(selected.picks, []);
});

test("additive Shift-click fills from the last clicked codon and preserves other picks", () => {
  const previous = pickCodons(picks(1), ref(6), true, false);
  const selected = pickCodons(previous, ref(4), true, true);
  assert.deepEqual(selected.picks.map(p => p.index).sort(), [1, 4, 5, 6]);
  assert.deepEqual(selected.anchor, ref(6));
  assert.deepEqual(pickCodons(selected, ref(3), false, true).picks.map(p => p.index), [3, 4, 5, 6]);
});

test("an additive drag keeps the original picks, even while the dragged span shrinks", () => {
  const previous = picks(1);
  assert.deepEqual(pickCodons(previous, ref(6), true, false, ref(4)).picks, [ref(1), ref(4), ref(5), ref(6)]);
  assert.deepEqual(pickCodons(previous, ref(4), true, false, ref(4)).picks, [ref(1), ref(4)]);
});

test("different CDSs can be picked, while Shift never invents a span between proteins", () => {
  const selected = pickCodons(picks(2), ref(5, "other"), true, false);
  assert.deepEqual(selected.picks, [ref(2), ref(5, "other")]);
  assert.deepEqual(pickCodons(selected, ref(4), false, true).picks, [ref(4)]);
});

test("a forward codon and a reverse codon can cross the origin", () => {
  assert.deepEqual(codonRanges(data({ start: 118, end: 6 }), picks(1)), [{ start: 118, end: 0 }]);
  assert.deepEqual(codonRanges(data({ start: 113, end: 1, strand: -1 }), picks(1)), [{ start: 119, end: 1 }]);
  assert.deepEqual(codonRanges(data({ start: 118, end: 6 }), pickCodons(picks(1), ref(3), false, true)), [{ start: 118, end: 6 }]);
});

test("spliced codons select exactly their three coding bases, leaving introns out", () => {
  const d = data({ start: 12, end: 34, locations: [{ start: 12, end: 13 }, { start: 30, end: 34 }] });
  assert.deepEqual(codonRanges(d, picks(1)), [{ start: 12, end: 13 }, { start: 30, end: 30 }]);
  assert.deepEqual(codonRanges(d, pickCodons(picks(1), ref(2), false, true)), [{ start: 12, end: 13 }, { start: 30, end: 33 }]);
  assert.deepEqual(codonRanges(d, picks(3)), [], "an incomplete terminal codon is not selectable");
});

const docWith = (sequence: string, features: SeqFeature[], circular = true): SeqData => ({
  name: "test", description: "", sequence, circular, primers: [], sources: [], features
});
const cds = (id: string, start: number, end: number, over: Partial<SeqFeature> = {}): SeqFeature => ({
  id, name: id, type: "CDS", start, end, strand: 1, notes: {}, raw: {}, ...over
});

test("selectedAminoAcidCount returns null for ordinary selections and empty codon picks", () => {
  const d = data();
  assert.equal(selectedAminoAcidCount(d, undefined), null);
  assert.equal(selectedAminoAcidCount(d, { picks: [], anchor: ref(1) }), null);
  assert.equal(selectedAminoAcidCount(docWith("", [cds("cds", 0, 2)]), picks(1)), null);
});

test("selectedAminoAcidCount tracks clicks, drags, shrunk drags, Shift-extend, toggles and removing the last pick", () => {
  const d = data();
  // Single click
  assert.equal(selectedAminoAcidCount(d, picks(2)), 1);
  // Dragged span in either direction
  assert.equal(selectedAminoAcidCount(d, pickCodons(undefined, ref(5), false, false, ref(2))), 4);
  assert.equal(selectedAminoAcidCount(d, pickCodons(undefined, ref(2), false, false, ref(5))), 4);
  // Shrunk drag
  const additive = pickCodons(picks(1), ref(6), true, false, ref(4));
  assert.equal(selectedAminoAcidCount(d, additive), 4);
  assert.equal(selectedAminoAcidCount(d, pickCodons(picks(1), ref(4), true, false, ref(4))), 2);
  // Shift-extend
  const extended = pickCodons(picks(2), ref(5), false, true);
  assert.equal(selectedAminoAcidCount(d, extended), 4);
  // Additive toggle and removing last pick
  let sel = pickCodons(picks(2), ref(5), true, false);
  assert.equal(selectedAminoAcidCount(d, sel), 2);
  sel = pickCodons(sel, ref(2), true, false);
  assert.equal(selectedAminoAcidCount(d, sel), 1);
  sel = pickCodons(sel, ref(5), true, false);
  assert.equal(selectedAminoAcidCount(d, sel), null);
});

test("selectedAminoAcidCount excludes stop codons, counts X, and keeps picked residues beyond an internal stop", () => {
  // Codons: 1=ATG(M), 2=GCT(A), 3=TAA(*), 4=GGN(X), 5=RYG(X), 6=TGA(*), 7=AAA(K)
  const d = docWith("ATGGCTTAAGGNRYGTGAAAA", [cds("cds", 0, 20)]);
  // Stop-only selections show 0 aa, not null.
  assert.equal(selectedAminoAcidCount(d, picks(3)), 0);
  assert.equal(selectedAminoAcidCount(d, pickCodons(picks(3), ref(6), true, false)), 0);
  // Ambiguous codons count as 1 aa each.
  assert.equal(selectedAminoAcidCount(d, picks(4)), 1);
  assert.equal(selectedAminoAcidCount(d, pickCodons(picks(4), ref(5), false, true)), 2);
  // Span across an internal stop excludes * and still counts picked residues beyond it.
  assert.equal(selectedAminoAcidCount(d, pickCodons(picks(1), ref(7), false, true)), 5);
  // Residue picked beyond an internal stop counts as 1 aa.
  assert.equal(selectedAminoAcidCount(d, picks(7)), 1);
  // Selection including terminal stop excludes only *.
  const term = docWith("ATGGCTTAA", [cds("cds", 0, 8)]);
  assert.equal(selectedAminoAcidCount(term, pickCodons(picks(1), ref(3), false, true)), 2);
});

test("selectedAminoAcidCount respects amber suppression (parameter and global setting), reverse strand, and U as T", () => {
  // Forward: 1=AUG(M), 2=uag(* or Q), 3=UAA(*)
  const fwd = docWith("AUGuagUAA", [cds("cds", 0, 8)]);
  // Reverse: top strand CUA -> revcomp UAG (* or Q); top strand UUA -> revcomp UAA (*); top strand CAU -> revcomp AUG (M)
  // Reading order 5'->3' on reverse strand: [8..6]=AUG(M), [5..3]=UAG(*/Q), [2..0]=UAA(*)
  const rev = docWith("UUACUACAU", [cds("cds", 0, 8, { strand: -1 })]);

  // Explicit amberAsQ parameter
  assert.equal(selectedAminoAcidCount(fwd, picks(2), false), 0);
  assert.equal(selectedAminoAcidCount(fwd, picks(2), true), 1);
  assert.equal(selectedAminoAcidCount(fwd, pickCodons(picks(1), ref(3), false, true), false), 1);
  assert.equal(selectedAminoAcidCount(fwd, pickCodons(picks(1), ref(3), false, true), true), 2);
  assert.equal(selectedAminoAcidCount(rev, picks(1), false), 1);
  assert.equal(selectedAminoAcidCount(rev, picks(2), false), 0);
  assert.equal(selectedAminoAcidCount(rev, picks(2), true), 1);
  assert.equal(selectedAminoAcidCount(rev, picks(3), true), 0);

  // Global useAmberSuppression setting (used by refreshStatus)
  assert.equal(selectedAminoAcidCount(fwd, picks(2)), 0);
  assert.equal(selectedAminoAcidCount(rev, picks(2)), 0);
  try {
    useAmberSuppression(true);
    assert.equal(selectedAminoAcidCount(fwd, picks(2)), 1);
    assert.equal(selectedAminoAcidCount(rev, picks(2)), 1);
    // Explicit parameter still overrides global setting.
    assert.equal(selectedAminoAcidCount(fwd, picks(2), false), 0);
  } finally {
    useAmberSuppression(false);
  }
  assert.equal(selectedAminoAcidCount(fwd, picks(2)), 0);
});

test("selectedAminoAcidCount respects /codon_start on forward and reverse CDSs", () => {
  // Forward with codon_start=2: skips base 0 ('A'), codon 1 = TAA (*), codon 2 = ATG (M)
  const fwd = docWith("ATAAATG", [cds("cds", 0, 6, { notes: { codon_start: ["2"] } })]);
  assert.equal(selectedAminoAcidCount(fwd, picks(1)), 0);
  assert.equal(selectedAminoAcidCount(fwd, picks(2)), 1);
  assert.equal(selectedAminoAcidCount(fwd, picks(3)), null);

  // Reverse with codon_start=3: skips 5'-most 2 bases on reverse strand (indices 7, 6),
  // leaving indices 5,4,3 (top CAT -> revcomp ATG = M) and 2,1,0 (top TTA -> revcomp TAA = *)
  const rev = docWith("TTACATGC", [cds("cds", 0, 7, { strand: -1, notes: { codon_start: ["3"] } })]);
  assert.equal(selectedAminoAcidCount(rev, picks(1)), 1);
  assert.equal(selectedAminoAcidCount(rev, picks(2)), 0);
  assert.equal(selectedAminoAcidCount(rev, pickCodons(picks(1), ref(2), false, true)), 1);
});

test("selectedAminoAcidCount handles spliced introns and circular origin-split codons", () => {
  // Spliced CDS: exon 1 = [0..1] ("TA"), exon 2 = [10..13] ("AATG") -> codon 1 = "TAA" (*), codon 2 = "ATG" (M)
  const spliced = docWith("TACCCCCCCC" + "AATG", [cds("cds", 0, 13, { locations: [{ start: 0, end: 1 }, { start: 10, end: 13 }] })], false);
  // Single codon split across an intron yields 2 base stretches, still 0 aa (stop) or 1 aa (non-stop).
  assert.equal(codonRanges(spliced, picks(1)).length, 2);
  assert.equal(selectedAminoAcidCount(spliced, picks(1)), 0);
  assert.equal(selectedAminoAcidCount(spliced, picks(2)), 1);
  assert.equal(selectedAminoAcidCount(spliced, pickCodons(picks(1), ref(2), false, true)), 1);

  // Circular forward origin-crossing CDS: last 2 bases "TA" + first 4 bases "AATG" -> codon 1 = "TAA" (*), codon 2 = "ATG" (M)
  const circFwd = docWith("AATGCCCC" + "TA", [cds("cds", 8, 3)], true);
  assert.equal(selectedAminoAcidCount(circFwd, picks(1)), 0);
  assert.equal(selectedAminoAcidCount(circFwd, picks(2)), 1);
  assert.equal(selectedAminoAcidCount(circFwd, pickCodons(picks(1), ref(2), false, true)), 1);

  // Circular reverse origin-crossing CDS: indices [1, 0, 9] = "T","A","C" -> comp "A","T","G" = M; [8, 7, 6] = "A","A","T" -> comp "T","T","A" = L
  // Sequence: 0='A', 1='T', 2..5='CCCC', 6='T', 7='A', 8='A', 9='C'
  const circRev = docWith("ATCCCCTAAC", [cds("cds", 6, 1, { strand: -1 })], true);
  assert.equal(selectedAminoAcidCount(circRev, picks(1)), 1);
  assert.equal(selectedAminoAcidCount(circRev, pickCodons(picks(1), ref(2), false, true)), 2);
});

test("selectedAminoAcidCount counts distinct (feature, index) picks across overlapping CDSs and deduplicates repeats", () => {
  // Two overlapping CDSs covering the exact same 6 bases:
  // a (forward): ATG(M), GCT(A); b (reverse): AGC(S), CAT(H)
  const d = docWith("ATGGCT", [cds("a", 0, 5, { strand: 1 }), cds("b", 0, 5, { strand: -1 })]);
  const both = pickCodons(picks(1), ref(2, "b"), true, false);
  // Both cover bases [0..2] (3 bp), yet represent 2 distinct residue picks.
  assert.deepEqual(codonRanges(d, { picks: [ref(1, "a"), ref(2, "b")], anchor: ref(1, "a") }), [{ start: 0, end: 2 }]);
  assert.equal(selectedAminoAcidCount(d, { picks: [ref(1, "a"), ref(2, "b")], anchor: ref(1, "a") }), 2);
  // Duplicate (feature, index) entry is only counted once.
  assert.equal(selectedAminoAcidCount(d, { picks: [ref(1, "a"), ref(1, "a"), ref(2, "b")], anchor: ref(1, "a") }), 2);
  assert.equal(selectedAminoAcidCount(d, both), 1, "stale feature id 'cds' is ignored while valid pick in 'b' is counted");
});

test("selectedAminoAcidCount ignores stale picks after feature removal, truncation, or type change", () => {
  const full = docWith("ATGGCTAAA", [cds("cds", 0, 8)]);
  const sel = pickCodons(picks(1), ref(3), false, true);
  assert.equal(selectedAminoAcidCount(full, sel), 3);

  // Truncated CDS: only codons 1 and 2 remain in range.
  const truncated = docWith("ATGGCTAAA", [cds("cds", 0, 5)]);
  assert.equal(selectedAminoAcidCount(truncated, sel), 2);
  assert.equal(selectedAminoAcidCount(truncated, picks(3)), null);

  // Feature deleted: all picks stale -> null.
  const deleted = docWith("ATGGCTAAA", []);
  assert.equal(selectedAminoAcidCount(deleted, sel), null);

  // Feature changed from CDS to misc_feature: no longer a coding translation -> null.
  const nonCoding = docWith("ATGGCTAAA", [cds("cds", 0, 8, { type: "misc_feature" })]);
  assert.equal(selectedAminoAcidCount(nonCoding, sel), null);

  // Non-integer or <= 0 index is ignored.
  assert.equal(selectedAminoAcidCount(full, { picks: [ref(0), ref(-1), ref(1.5)], anchor: ref(1) }), null);
});

test("selectedAminoAcidCount integrates with DocStore selection, edits, and undo/redo", () => {
  const store = new DocStore(docWith("ATGGCTTAA", [cds("cds", 0, 8)]));
  // Ordinary range and whole-feature focus do not set codons -> null.
  store.selectRange({ start: 0, end: 8 }, { kind: "feature", id: "cds" });
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), null);
  store.selectRange({ start: 0, end: 5 });
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), null);

  // Selecting all 3 codons (M, A, *) gives 2 aa.
  const all = pickCodons(picks(1), ref(3), false, true);
  store.select({ ranges: codonRanges(store.data, all), codons: all });
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), 2);

  // Sequence edit clears codons -> null; undo restores them -> 2 aa.
  store.apply({ ...store.data, sequence: "ATGTTTTAA" }, "Edit base");
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), null);
  store.undo();
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), 2);
  store.redo();
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), null);
  store.undo();

  // Deleting the CDS without changing bases leaves stale picks, which count as null.
  store.apply({ ...store.data, features: [] }, "Delete feature");
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), null);
  store.undo();
  assert.equal(selectedAminoAcidCount(store.data, store.selection.codons), 2);
});
