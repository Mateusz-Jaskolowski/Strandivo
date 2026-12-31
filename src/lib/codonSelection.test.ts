// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { DocStore } from "../doc/store.ts";
import { codonRanges, pickCodons, selectedAminoAcidCount, selectedCodonProtein, type CodonRef } from "./codonSelection.ts";
import { useAmberSuppression } from "./genetics.ts";
import { proteinProperties } from "./proteinProperties.ts";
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

test("selectedCodonProtein returns null for ordinary selections and invalid or stale picks", () => {
  const full = docWith("ATGGCTAAA", [cds("cds", 0, 8)]);
  assert.equal(selectedCodonProtein(full, undefined), null);
  assert.equal(selectedCodonProtein(full, { picks: [], anchor: ref(1) }), null);
  assert.equal(selectedCodonProtein(docWith("", [cds("cds", 0, 2)]), picks(1)), null);
  assert.equal(selectedCodonProtein(full, { picks: [ref(0), ref(-1), ref(1.5), ref(4)], anchor: ref(1) }), null);
  assert.equal(selectedCodonProtein(docWith("ATGGCTAAA", []), picks(1)), null);
  assert.equal(selectedCodonProtein(docWith("ATGGCTAAA", [cds("cds", 0, 8, { type: "misc_feature" })]), picks(1)), null);
});

test("selectedCodonProtein calculates properties for single codon, forward/reverse drags, and unsorted or duplicated picks", () => {
  // Forward: 1=ATG(M), 2=TGG(W), 3=TAT(Y), 4=TGT(C), 5=TGC(C)
  const fwd = docWith("ATGTGGTATTGTTGC", [cds("cds", 0, 14)]);
  const single = selectedCodonProtein(fwd, picks(2));
  assert.ok(single?.contiguous);
  assert.equal(single.aaCount, 1);
  assert.equal(single.contiguous.feature.id, "cds");
  assert.equal(single.contiguous.startResidue, 2);
  assert.equal(single.contiguous.endResidue, 2);
  assert.equal(single.contiguous.sequence, "W");
  assert.equal(single.contiguous.chain, "W");
  assert.deepEqual(single.contiguous.properties, proteinProperties("W"));
  assert.equal(single.contiguous.properties.reduced, 5500);
  assert.equal(single.contiguous.stopResidue, null);
  assert.equal(single.contiguous.startsWithStop, false);
  assert.equal(single.contiguous.endsWithStop, false);

  // Forward drag and backward drag yield identical contiguous peptide with 2 Cys (disulfides).
  const dragFwd = selectedCodonProtein(fwd, pickCodons(undefined, ref(5), false, false, ref(1)));
  const dragBack = selectedCodonProtein(fwd, pickCodons(undefined, ref(1), false, false, ref(5)));
  const unsortedDup = selectedCodonProtein(fwd, {
    picks: [ref(4), ref(2), ref(5), ref(2), ref(1), ref(3), ref(1, "deleted")],
    anchor: ref(4)
  });
  for (const res of [dragFwd, dragBack, unsortedDup]) {
    assert.ok(res?.contiguous);
    assert.equal(res.aaCount, 5);
    assert.equal(res.contiguous.startResidue, 1);
    assert.equal(res.contiguous.endResidue, 5);
    assert.equal(res.contiguous.sequence, "MWYCC");
    assert.equal(res.contiguous.chain, "MWYCC");
    assert.deepEqual(res.contiguous.properties, proteinProperties("MWYCC"));
    assert.equal(res.contiguous.properties.cys, 2);
    assert.equal(res.contiguous.properties.reduced, 5500 + 1490);
    assert.equal(res.contiguous.properties.cystines, 5500 + 1490 + 125);
  }

  // Reverse-strand CDS: top strand "GCAACAATACCACAT" -> revcomp "ATGTGGTATTGTTGC" = MWYCC
  const rev = docWith("GCAACAATACCACAT", [cds("rev", 0, 14, { strand: -1 })]);
  const revDrag = selectedCodonProtein(rev, pickCodons(undefined, ref(2, "rev"), false, false, ref(4, "rev")));
  assert.ok(revDrag?.contiguous);
  assert.equal(revDrag.aaCount, 3);
  assert.equal(revDrag.contiguous.startResidue, 2);
  assert.equal(revDrag.contiguous.endResidue, 4);
  assert.equal(revDrag.contiguous.sequence, "WYC");
  assert.equal(revDrag.contiguous.chain, "WYC");
  assert.deepEqual(revDrag.contiguous.properties, proteinProperties("WYC"));
});

test("selectedCodonProtein handles absence of Trp/Tyr/Cys and unknown residue X", () => {
  // 1=ATG(M), 2=GCT(A), 3=AAA(K), 4=GGN(X)
  const d = docWith("ATGGCTAAAGGN", [cds("cds", 0, 11)]);
  const noChromophore = selectedCodonProtein(d, pickCodons(picks(1), ref(3), false, true));
  assert.ok(noChromophore?.contiguous);
  assert.equal(noChromophore.aaCount, 3);
  assert.equal(noChromophore.contiguous.sequence, "MAK");
  assert.equal(noChromophore.contiguous.properties.trp, 0);
  assert.equal(noChromophore.contiguous.properties.tyr, 0);
  assert.equal(noChromophore.contiguous.properties.cys, 0);
  assert.equal(noChromophore.contiguous.properties.reduced, 0);
  assert.ok(noChromophore.contiguous.properties.mass !== null);

  const withUnknown = selectedCodonProtein(d, pickCodons(picks(1), ref(4), false, true));
  assert.ok(withUnknown?.contiguous);
  assert.equal(withUnknown.aaCount, 4);
  assert.equal(withUnknown.contiguous.sequence, "MAKX");
  assert.equal(withUnknown.contiguous.chain, "MAKX");
  assert.equal(withUnknown.contiguous.properties.unknown, 1);
  assert.equal(withUnknown.contiguous.properties.mass, null);
  assert.equal(withUnknown.contiguous.properties.reduced, null);
});

test("selectedCodonProtein handles terminal stop, internal stop in CDS coordinates, and stop-leading selections", () => {
  // 1=ATG(M), 2=TGG(W), 3=TAT(Y), 4=TAA(*), 5=TGT(C), 6=TGC(C), 7=TGA(*)
  const d = docWith("ATGTGGTATTAATGTTGCTGA", [cds("cds", 0, 20)]);

  // Terminal stop (residues 2–4: WY*)
  const term = selectedCodonProtein(d, pickCodons(picks(2), ref(4), false, true));
  assert.ok(term?.contiguous);
  assert.equal(term.aaCount, 2);
  assert.equal(term.contiguous.startResidue, 2);
  assert.equal(term.contiguous.endResidue, 4);
  assert.equal(term.contiguous.sequence, "WY*");
  assert.equal(term.contiguous.chain, "WY");
  assert.equal(term.contiguous.stopResidue, null);
  assert.equal(term.contiguous.startsWithStop, false);
  assert.equal(term.contiguous.endsWithStop, true);
  assert.deepEqual(term.contiguous.properties, proteinProperties("WY*"));

  // Internal stop (residues 2–6: WY*CC) -> stop at CDS residue 4!
  const internal = selectedCodonProtein(d, pickCodons(picks(2), ref(6), false, true));
  assert.ok(internal?.contiguous);
  assert.equal(internal.aaCount, 4);
  assert.equal(internal.aaCount, selectedAminoAcidCount(d, pickCodons(picks(2), ref(6), false, true)));
  assert.equal(internal.contiguous.startResidue, 2);
  assert.equal(internal.contiguous.endResidue, 6);
  assert.equal(internal.contiguous.sequence, "WY*CC");
  assert.equal(internal.contiguous.chain, "WY");
  assert.equal(internal.contiguous.stopResidue, 4);
  assert.equal(internal.contiguous.startsWithStop, false);
  assert.equal(internal.contiguous.endsWithStop, false);
  assert.equal(internal.contiguous.properties.residues, 2);
  assert.equal(internal.contiguous.properties.cys, 0);

  // Stop-only pick (residue 4: *)
  const stopOnly = selectedCodonProtein(d, picks(4));
  assert.ok(stopOnly?.contiguous);
  assert.equal(stopOnly.aaCount, 0);
  assert.equal(stopOnly.contiguous.startResidue, 4);
  assert.equal(stopOnly.contiguous.endResidue, 4);
  assert.equal(stopOnly.contiguous.sequence, "*");
  assert.equal(stopOnly.contiguous.chain, "");
  assert.equal(stopOnly.contiguous.stopResidue, null);
  assert.equal(stopOnly.contiguous.startsWithStop, true);
  assert.equal(stopOnly.contiguous.endsWithStop, true);
  assert.equal(stopOnly.contiguous.properties.mass, null);

  // Span starting with a stop (residues 4–6: *CC)
  const leadingStop = selectedCodonProtein(d, pickCodons(picks(4), ref(6), false, true));
  assert.ok(leadingStop?.contiguous);
  assert.equal(leadingStop.aaCount, 2);
  assert.equal(leadingStop.contiguous.sequence, "*CC");
  assert.equal(leadingStop.contiguous.chain, "");
  assert.equal(leadingStop.contiguous.stopResidue, 4);
  assert.equal(leadingStop.contiguous.startsWithStop, true);
  assert.equal(leadingStop.contiguous.endsWithStop, false);
  assert.equal(leadingStop.contiguous.properties.mass, null);
});

test("selectedCodonProtein respects /codon_start, U-as-T, spliced exons across an intron, and circular origin-split codons", () => {
  // Forward /codon_start=2 with U-as-T: skips 'A', codon 1=AUG(M), codon 2=UGG(W)
  const csFwd = docWith("AAUGUGG", [cds("cds", 0, 6, { notes: { codon_start: ["2"] } })]);
  const csRes = selectedCodonProtein(csFwd, pickCodons(picks(1), ref(2), false, true));
  assert.ok(csRes?.contiguous);
  assert.equal(csRes.aaCount, 2);
  assert.equal(csRes.contiguous.sequence, "MW");
  assert.equal(csRes.contiguous.properties.reduced, 5500);

  // Reverse /codon_start=3 with U-as-T: skips indices 7,6; [5..3]=CAU -> AUG(M), [2..0]=CCA -> UGG(W)
  const csRev = docWith("CCACAUGG", [cds("cds", 0, 7, { strand: -1, notes: { codon_start: ["3"] } })]);
  const csRevRes = selectedCodonProtein(csRev, pickCodons(picks(1), ref(2), false, true));
  assert.ok(csRevRes?.contiguous);
  assert.equal(csRevRes.contiguous.sequence, "MW");

  // Spliced exons across an intron (DNA ranges are split, yet residues 1–2 are contiguous!).
  // Exon 1: [0..1]="AT", Exon 2: [10..13]="GTGG" -> codon 1="ATG"(M), codon 2="TGG"(W)
  const spliced = docWith("ATCCCCCCCCGTGG", [cds("cds", 0, 13, { locations: [{ start: 0, end: 1 }, { start: 10, end: 13 }] })], false);
  const splicedSel = pickCodons(picks(1), ref(2), false, true);
  assert.equal(codonRanges(spliced, splicedSel).length, 2);
  const splicedRes = selectedCodonProtein(spliced, splicedSel);
  assert.ok(splicedRes?.contiguous);
  assert.equal(splicedRes.aaCount, 2);
  assert.equal(splicedRes.contiguous.startResidue, 1);
  assert.equal(splicedRes.contiguous.endResidue, 2);
  assert.equal(splicedRes.contiguous.sequence, "MW");
  assert.equal(splicedRes.contiguous.properties.reduced, 5500);

  // Circular origin-split forward CDS: [8..9]="AT" + [0..3]="GTGG" -> codon 1="ATG"(M), codon 2="TGG"(W)
  const circFwd = docWith("GTGGCCCCAT", [cds("cds", 8, 3)], true);
  const circFwdRes = selectedCodonProtein(circFwd, pickCodons(picks(1), ref(2), false, true));
  assert.ok(circFwdRes?.contiguous);
  assert.equal(circFwdRes.contiguous.sequence, "MW");

  // Circular origin-split reverse CDS: indices [1,0,9]="T","A","C" -> comp "ATG"(M); [8,7,6]="A","C","C" -> comp "TGG"(W)
  const circRev = docWith("ATCCCCCCAC", [cds("cds", 6, 1, { strand: -1 })], true);
  const circRevRes = selectedCodonProtein(circRev, pickCodons(picks(1), ref(2), false, true));
  assert.ok(circRevRes?.contiguous);
  assert.equal(circRevRes.contiguous.sequence, "MW");
});

test("selectedCodonProtein respects amber suppression via parameter and global setting", () => {
  // 1=ATG(M), 2=TAG(*/Q), 3=TGG(W)
  const d = docWith("ATGTAGTGG", [cds("cds", 0, 8)]);
  const span = pickCodons(picks(1), ref(3), false, true);

  const off = selectedCodonProtein(d, span, false);
  assert.ok(off?.contiguous);
  assert.equal(off.aaCount, 2);
  assert.equal(off.contiguous.sequence, "M*W");
  assert.equal(off.contiguous.chain, "M");
  assert.equal(off.contiguous.stopResidue, 2);
  assert.equal(off.contiguous.properties.trp, 0);

  const on = selectedCodonProtein(d, span, true);
  assert.ok(on?.contiguous);
  assert.equal(on.aaCount, 3);
  assert.equal(on.contiguous.sequence, "MQW");
  assert.equal(on.contiguous.chain, "MQW");
  assert.equal(on.contiguous.stopResidue, null);
  assert.equal(on.contiguous.properties.trp, 1);
  assert.equal(on.contiguous.properties.reduced, 5500);

  // Global useAmberSuppression setting (used by Inspector and status bar)
  try {
    useAmberSuppression(true);
    const globOn = selectedCodonProtein(d, picks(2));
    assert.ok(globOn?.contiguous);
    assert.equal(globOn.aaCount, 1);
    assert.equal(globOn.contiguous.sequence, "Q");
    assert.equal(globOn.contiguous.startsWithStop, false);
    assert.ok(globOn.contiguous.properties.mass !== null);
  } finally {
    useAmberSuppression(false);
  }
  const globOff = selectedCodonProtein(d, picks(2));
  assert.ok(globOff?.contiguous);
  assert.equal(globOff.aaCount, 0);
  assert.equal(globOff.contiguous.sequence, "*");
  assert.equal(globOff.contiguous.startsWithStop, true);
  assert.equal(globOff.contiguous.properties.mass, null);
});

test("selectedCodonProtein sets contiguous to null for non-contiguous or multi-CDS picks while keeping aaCount", () => {
  const d = docWith("ATGTGGTATTGTTGC", [
    cds("a", 0, 14, { strand: 1 }),
    cds("b", 0, 14, { strand: -1 })
  ]);

  // Separate ⌘/Ctrl-picked codons in the same CDS: residues 1 and 4 (gap at 2–3)
  const separate = pickCodons(picks(1), ref(4, "a"), true, false);
  // Note: picks(1) uses feature "cds", so build with feature "a" explicitly:
  const sepA = pickCodons(pickCodons(undefined, ref(1, "a"), false, false), ref(4, "a"), true, false);
  const sepRes = selectedCodonProtein(d, sepA);
  assert.ok(sepRes);
  assert.equal(sepRes.aaCount, 2);
  assert.equal(sepRes.aaCount, selectedAminoAcidCount(d, sepA));
  assert.equal(sepRes.contiguous, null);
  // Sanity: stale 'cds' in `separate` was ignored so only valid 'a':4 remains -> single contiguous residue!
  assert.equal(selectedCodonProtein(d, separate)?.contiguous?.startResidue, 4);

  // Picks across multiple CDSs (even overlapping the same bases) -> contiguous is null.
  const multiCds = { picks: [ref(1, "a"), ref(2, "b")], anchor: ref(1, "a") };
  const multiRes = selectedCodonProtein(d, multiCds);
  assert.ok(multiRes);
  assert.equal(multiRes.aaCount, 2);
  assert.equal(multiRes.aaCount, selectedAminoAcidCount(d, multiCds));
  assert.equal(multiRes.contiguous, null);
});
