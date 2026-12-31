// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Pairs of primers that face each other. Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { hasDimerIssue, overTmLimit, pairDimerLabel, pairDimerWarnings, parseTmLimit, primerPairs, TM_APART, TM_APART_MAX, withinTmLimit, type PairInput } from "./primerPairs.ts";
import { MAX_PRODUCT, pcrProduct } from "./pcr.ts";
import { DIMER_BASES } from "./primers.ts";
import { reverseComplement, type SeqPrimer } from "./seqdata.ts";

const puc19 = (): string => {
  const gb = readFileSync(new URL("../../testdata/e2e/pUC19-annotated.gb", import.meta.url), "utf8");
  return gb.split("ORIGIN")[1].replace(/[^acgtn]/gi, "").toUpperCase();
};

const seq = puc19();
const primer = (name: string, start: number, end: number, strand: 1 | -1): SeqPrimer => ({
  id: name,
  name,
  start,
  end,
  strand,
  bases: strand === 1 ? seq.slice(start, end + 1) : reverseComplement(seq.slice(start, end + 1)),
  notes: {},
  raw: {}
});
const input = (p: SeqPrimer, tm: number | null = 60): PairInput => ({ primer: p, tm });
const names = (ps: ReturnType<typeof primerPairs>) => ps.map(x => [x.forward.name, x.reverse.name, x.length]);

test("a forward and a reverse primer that face each other make a pair, shortest first", () => {
  const f1 = primer("F1", 100, 119, 1);
  const f2 = primer("F2", 500, 519, 1);
  const r1 = primer("R1", 700, 719, -1);
  const pairs = primerPairs([input(f1), input(f2), input(r1)], seq, true);
  assert.deepEqual(names(pairs), [
    ["F2", "R1", 220],
    ["F1", "R1", 620]
  ]);
});

test("two primers the same way round are no pair", () => {
  const pairs = primerPairs([input(primer("F1", 100, 119, 1)), input(primer("F2", 500, 519, 1))], seq, true);
  assert.deepEqual(pairs, []);
});

test("a product longer than the limit is left out, which is all that bounds a circle", () => {
  // Going round the plasmid, a reverse primer before the forward one still faces it.
  const f = primer("F", 2000, 2019, 1);
  const r = primer("R", 100, 119, -1);
  assert.deepEqual(names(primerPairs([input(f), input(r)], seq, true)), [["F", "R", 806]]);
  assert.deepEqual(primerPairs([input(f), input(r)], seq, true, 500), []);
  // On a linear sequence they don't face each other at all.
  assert.deepEqual(primerPairs([input(f), input(r)], seq, false), []);
});

test("the span check never drops a pair that makes a product", () => {
  // Long enough that pairs run past MAX_PRODUCT, which is what the check is there for.
  const long = seq.repeat(6);
  const at = (start: number, strand: 1 | -1, length = 20): SeqPrimer => ({
    id: `${strand}:${start}`,
    name: `${strand === 1 ? "F" : "R"}${start}`,
    start,
    end: start + length - 1,
    strand,
    bases: strand === 1 ? long.slice(start, start + length) : reverseComplement(long.slice(start, start + length)),
    notes: {},
    raw: {}
  });
  // A primer whose site spans a deletion: 40 bases over 120 of template, so its product
  // comes out 80 shorter than the span between the two sites. Allowing for its whole site
  // is what keeps such a pair, and what a slack of the primers' own lengths would miss.
  const deleting = (start: number, del: number, strand: 1 | -1): SeqPrimer => {
    const top = long.slice(start, start + 20) + long.slice(start + 20 + del, start + 40 + del);
    return { id: `del:${strand}:${start}`, name: `D${start}`, start, end: start + 40 + del - 1, strand, bases: strand === 1 ? top : reverseComplement(top), notes: {}, raw: {} };
  };
  const spread = [0, 400, 5_000, 9_000, 14_800, 15_200];
  const primers = [
    ...spread.map(s => at(s, 1)),
    ...spread.map(s => at(s + 100, -1)),
    at(long.length - 60, 1),
    at(long.length - 30, -1),
    deleting(300, 80, 1),
    deleting(14_950, 80, -1)
  ];
  // The pair the slack exists for: 15,070 bases of template, an 80-base deletion, and so a
  // product just inside the cap.
  const near = primerPairs([input(at(0, 1)), input(deleting(14_950, 80, -1))], long, true);
  assert.deepEqual(near.map(p => p.length), [14_990]);
  for (const circular of [true, false]) {
    const got = primerPairs(primers.map(p => input(p)), long, circular);
    // What the list would be if every product were built, which is what the check stands in for.
    const all = [];
    for (const f of primers.filter(p => p.strand === 1)) {
      for (const r of primers.filter(p => p.strand === -1)) {
        const product = pcrProduct(long, circular, f, r);
        if (product && product.length <= MAX_PRODUCT) all.push([f.name, r.name, product.length]);
      }
    }
    assert.deepEqual(
      got.map(p => [p.forward.name, p.reverse.name, p.length]).sort(),
      all.sort(),
      `circular: ${circular}`
    );
    assert.ok(all.length, "the fixture should make some products");
  }
});

test("the Tms are reported as they came, and how far apart they are", () => {
  const f = primer("F", 100, 119, 1);
  const r = primer("R", 700, 719, -1);
  const [pair] = primerPairs([input(f, 64.2), input(r, 57.1)], seq, true);
  assert.equal(pair.tmForward, 64.2);
  assert.equal(pair.tmReverse, 57.1);
  assert.equal(pair.tmApart!.toFixed(1), "7.1");
  // A primer whose Tm can't be worked out leaves the difference unknown.
  assert.equal(primerPairs([input(f, null), input(r, 57.1)], seq, true)[0].tmApart, null);
});

test("pairs whose Tms are further apart than the limit are counted out, unknown Tms kept", () => {
  const f1 = primer("F1", 100, 119, 1);
  const f2 = primer("F2", 300, 319, 1);
  const f3 = primer("F3", 400, 419, 1);
  const r = primer("R", 700, 719, -1);
  // F1 is 5.04 °C from R, shown as 5.0 °C, so within 5; F2 is 5.06 °C, shown as 5.1, so over.
  const pairs = primerPairs([input(f1, 65.04), input(f2, 65.06), input(f3, null), input(r, 60)], seq, true);
  const { within, over } = withinTmLimit(pairs, 5);
  assert.deepEqual(within.map(x => x.forward.name), ["F3", "F1"]);
  assert.equal(over, 1);
  assert.equal(overTmLimit(pairs.find(x => x.forward.name === "F2")!, 5), true);
  assert.equal(overTmLimit(pairs.find(x => x.forward.name === "F3")!, 0), false);
  // A limit of nothing keeps only pairs of the same Tm, and a wide one keeps them all.
  assert.equal(withinTmLimit(pairs, 0).over, 2);
  assert.equal(withinTmLimit(pairs, 30).over, 0);
});

test("a kept limit is read back, or the usual 5 °C if it can't be one", () => {
  assert.equal(parseTmLimit(3), 3);
  assert.equal(parseTmLimit("2.5"), 2.5);
  assert.equal(parseTmLimit(2.3), 2.5);
  assert.equal(parseTmLimit(0), 0);
  assert.equal(parseTmLimit(99), TM_APART_MAX);
  for (const bad of [undefined, null, "", "abc", -1, NaN, Infinity, {}]) assert.equal(parseTmLimit(bad), TM_APART);
});

test("dimer helpers distinguish none, threshold boundary (3 vs 4+ bp), cross, self, and both", () => {
  // No dimer (0 bp) and sub-threshold (3 bp cross-dimer): no issue, no label, no warnings.
  assert.equal(hasDimerIssue({ crossDimer: 0, selfDimerForward: 0, selfDimerReverse: 0 }), false);
  assert.equal(hasDimerIssue({ crossDimer: DIMER_BASES - 1, selfDimerForward: DIMER_BASES - 1, selfDimerReverse: DIMER_BASES - 1 }), false);
  assert.equal(pairDimerLabel({ crossDimer: 3, selfDimerForward: 3, selfDimerReverse: 2 }), null);
  assert.deepEqual(pairDimerWarnings({ name: "F", bases: "ACACACACACAC" }, { name: "R", bases: "AGAGAGAGAGAG" }), []);
  // 3 bp cross-dimer (3′ end "GGG" pairs with "CCC" in reverse) stays below DIMER_BASES (4).
  assert.deepEqual(pairDimerWarnings({ name: "F", bases: "AAAAAAAAAGGG" }, { name: "R", bases: "AAAAAAAAACCC" }), []);

  // Cross-dimer at threshold (4 bp, both 3′ ends pair) and directional internal match (5 bp).
  assert.equal(hasDimerIssue({ crossDimer: 4, selfDimerForward: 2, selfDimerReverse: 1 }), true);
  assert.equal(pairDimerLabel({ crossDimer: 4, selfDimerForward: 2, selfDimerReverse: 1 }), "Cross 4 bp");
  assert.deepEqual(pairDimerWarnings({ name: "F", bases: "AAAAAAAGGGG" }, { name: "R", bases: "AAAAAAACCCC" }), [
    "Both primers' 3′ ends pair with the other primer over 4 bases, so they may make primer dimer."
  ]);
  // Reverse primer's 3′ end pairing internally with forward primer names only the reverse primer's 3′ end.
  assert.deepEqual(pairDimerWarnings({ name: "F", bases: "CCCCCAAAAAA" }, { name: "R", bases: "AAAAAAGGGGG" }), [
    "R's 3′ end pairs with F over 5 bases, so they may make primer dimer."
  ]);
  // Asymmetric mutual cross-dimer names both lengths accurately (F 3′ "CCCC" = 4 bp, R 3′ "GGGGGG" = 6 bp).
  assert.deepEqual(pairDimerWarnings({ name: "F", bases: "CCCCCCAAAAACCCC" }, { name: "R", bases: "TTTTCGGGGGG" }), [
    "Both primers' 3′ ends pair with the other primer (F over 4 bases, R over 6 bases), so they may make primer dimer."
  ]);
  // Identical primer names are disambiguated by strand in cross- and self-dimer warnings.
  assert.deepEqual(pairDimerWarnings({ name: "P1", bases: "CCCCCAAAAAA" }, { name: "P1", bases: "AAAAAAGGGGG" }), [
    "P1 (reverse)'s 3′ end pairs with P1 (forward) over 5 bases, so they may make primer dimer."
  ]);
  assert.deepEqual(pairDimerWarnings({ name: "P1", bases: "AAAAAACGCG" }, { name: "P1", bases: "TTTTTTGAATTC" }), [
    "P1 (forward)'s 3′ end pairs with itself over 4 bases.",
    "P1 (reverse)'s 3′ end pairs with itself over 6 bases."
  ]);
  // Ambiguous IUPAC letters and punctuation never count as definite Watson-Crick dimer pairs.
  assert.deepEqual(pairDimerWarnings({ name: "N-F", bases: "AAAAAAANNNN" }, { name: "N-R", bases: "TTTTTTTNNNN" }), []);
  assert.deepEqual(pairDimerWarnings({ name: "Gap-F", bases: "AAAAAAA----" }, { name: "Gap-R", bases: "TTTTTTT----" }), []);

  // Forward self-dimer only.
  assert.equal(hasDimerIssue({ crossDimer: 2, selfDimerForward: 6, selfDimerReverse: 2 }), true);
  assert.equal(pairDimerLabel({ crossDimer: 2, selfDimerForward: 6, selfDimerReverse: 2 }), "Self 6 bp");
  assert.deepEqual(pairDimerWarnings({ name: "Fwd-1", bases: "CCCCCCGAATTC" }, { name: "Rev-1", bases: "AAAAAAAAAAAA" }), [
    "Fwd-1's 3′ end pairs with itself over 6 bases."
  ]);

  // Reverse self-dimer only.
  assert.equal(hasDimerIssue({ crossDimer: 0, selfDimerForward: 1, selfDimerReverse: 4 }), true);
  assert.equal(pairDimerLabel({ crossDimer: 0, selfDimerForward: 1, selfDimerReverse: 4 }), "Self 4 bp");
  assert.deepEqual(pairDimerWarnings({ name: "Fwd-1", bases: "TTTTTTTTTTTT" }, { name: "Rev-1", bases: "TTTTTTTCGCG" }), [
    "Rev-1's 3′ end pairs with itself over 4 bases."
  ]);

  // Both primers self-dimer (no cross-dimer): label uses the larger self-dimer, warnings list both.
  assert.equal(pairDimerLabel({ crossDimer: 0, selfDimerForward: 4, selfDimerReverse: 6 }), "Self 6 bp");
  assert.deepEqual(pairDimerWarnings({ name: "Fwd-1", bases: "AAAAAACGCG" }, { name: "Rev-1", bases: "TTTTTTGAATTC" }), [
    "Fwd-1's 3′ end pairs with itself over 4 bases.",
    "Rev-1's 3′ end pairs with itself over 6 bases."
  ]);

  // Both cross-dimer and self-dimer: combined label and all applicable warning sentences.
  assert.equal(hasDimerIssue({ crossDimer: 5, selfDimerForward: 6, selfDimerReverse: 4 }), true);
  assert.equal(pairDimerLabel({ crossDimer: 5, selfDimerForward: 6, selfDimerReverse: 4 }), "Cross 5 · self 6 bp");
  assert.deepEqual(pairDimerWarnings({ name: "Fwd-1", bases: "AAAAAAGAATTC" }, { name: "Rev-1", bases: "TTTTTTGAATTC" }), [
    "Both primers' 3′ ends pair with the other primer over 6 bases, so they may make primer dimer.",
    "Fwd-1's 3′ end pairs with itself over 6 bases.",
    "Rev-1's 3′ end pairs with itself over 6 bases."
  ]);
});

test("dimer checks handle mixed case and U as T", () => {
  const fwd = { name: "RNA-F", bases: "aaaagaaUuc" };
  const rev = { name: "RNA-R", bases: "uuuuGaauuc" };
  // "GAAUUC" -> "GAATTC" is a 6-base palindrome, so both self-dimer and cross-dimer are 6 bp.
  assert.deepEqual(pairDimerWarnings(fwd, rev), [
    "Both primers' 3′ ends pair with the other primer over 6 bases, so they may make primer dimer.",
    "RNA-F's 3′ end pairs with itself over 6 bases.",
    "RNA-R's 3′ end pairs with itself over 6 bases."
  ]);
  // Pure cross-dimer where U-as-T makes 4 bp ("ATTG" pairs with "CAAT" in reverse) with no self-dimers.
  assert.deepEqual(pairDimerWarnings({ name: "U-F", bases: "cccccccAUUG" }, { name: "U-R", bases: "cccccccCAAu" }), [
    "Both primers' 3′ ends pair with the other primer over 4 bases, so they may make primer dimer."
  ]);
});

test("primerPairs records cross-dimer and forward/reverse self-dimer lengths on each pair", () => {
  // Construct two clean primers from pUC19, then add 5′ tails complementary to their 3′ ends
  // so dimer lengths are deterministic and independent of the template sequence.
  const fClean = primer("Clean-F", 100, 119, 1);
  const rClean = primer("Clean-R", 500, 519, -1);
  const fEnd6 = fClean.bases.slice(-6);
  const rEnd6 = rClean.bases.slice(-6);
  const fDimer: SeqPrimer = { ...fClean, id: "Dimer-F", name: "Dimer-F", bases: reverseComplement(fEnd6).toLowerCase() + fClean.bases };
  const rDimer: SeqPrimer = {
    ...rClean,
    id: "Dimer-R",
    name: "Dimer-R",
    bases: reverseComplement(fEnd6).replaceAll("T", "u") + reverseComplement(rEnd6) + rClean.bases
  };
  const [pair] = primerPairs([input(fDimer), input(rDimer)], seq, true);
  assert.ok(pair.crossDimer >= 6, `expected crossDimer >= 6, got ${pair.crossDimer}`);
  assert.ok(pair.selfDimerForward >= 6, `expected selfDimerForward >= 6, got ${pair.selfDimerForward}`);
  assert.ok(pair.selfDimerReverse >= 6, `expected selfDimerReverse >= 6, got ${pair.selfDimerReverse}`);
  assert.equal(hasDimerIssue(pair), true);
  assert.equal(pairDimerLabel(pair), `Cross ${pair.crossDimer} · self ${Math.max(pair.selfDimerForward, pair.selfDimerReverse)} bp`);
});
