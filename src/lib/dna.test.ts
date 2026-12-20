// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { complementBase } from "./chromatogram.ts";
import { digestSites, rescanSites, scanSites } from "./enzymes.ts";
import { findBases } from "./findBases.ts";
import { consequenceIn, frameChains, translateCodon, useAmberSuppression } from "./genetics.ts";
import { findOrfs } from "./orfs.ts";
import { DEFAULT_TM, TM_METHODS, countBindingSites, findBindingSites, meltingTemp, primerReport, tailMatches } from "./primers.ts";
import { complement, reverseComplement } from "./seqdata.ts";
import type { Difference } from "./types.ts";

test("complementing keeps the IUPAC code and case in both reads and documents", () => {
  const alphabet = "ACGTURYSWKMBDHVN";
  const paired = "TGCAAYRSWMKVHDBN";
  for (const [s, expected] of [[alphabet, paired], [alphabet.toLowerCase(), paired.toLowerCase()]]) {
    assert.equal(complement(s), expected);
    assert.equal([...s].map(complementBase).join(""), expected);
    assert.equal(reverseComplement(s), [...expected].reverse().join(""));
  }
  assert.equal(complement("A-?"), "T-?");
  assert.equal(complementBase("?"), "N");
});

test("U and T give the same cut sites in a digest, full scan and edited window", () => {
  const flank = "C".repeat(180);
  for (const circular of [false, true]) {
    const sequence = circular ? "uUC" + flank + "GAA" : flank + "GAAuUC" + flank;
    const dna = sequence.replace("uU", "tT");
    const before = sequence.replace("uU", "CC");
    const expected = scanSites(dna, circular);
    assert.equal(expected.filter(h => h.enzyme === "EcoRI").length, 1);
    assert.deepEqual(scanSites(sequence, circular), expected);
    assert.deepEqual(digestSites(sequence, circular, ["EcoRI"]), digestSites(dna, circular, ["EcoRI"]));
    const hits = scanSites(before, circular);
    assert.deepEqual(rescanSites({ sequence: before, circular, hits }, sequence, circular), expected);
  }
});

test("Find reads U on either side of the search, on both strands and across the origin", () => {
  assert.deepEqual(findBases("aUgggcaU", false, "ATG", 10), [
    { start: 0, end: 2, strand: 1 },
    { start: 5, end: 7, strand: -1 }
  ]);
  assert.deepEqual(findBases("TTTTT", false, "u UU", 2), [
    { start: 0, end: 2, strand: 1 },
    { start: 1, end: 3, strand: 1 }
  ]);
  assert.deepEqual(findBases("uUCCGAA", true, "GAATTC", 10), [{ start: 4, end: 2, strand: 1 }]);
  assert.deepEqual(findBases("uUCCGAA", false, "GAATTC", 10), []);
});

test("primer searches and DNA Tm methods read U as T without losing positions", () => {
  const dna = "ACGTCAGTACGATCGTAGCTAGCA";
  const withU = dna.replace("T", "u").replaceAll("T", "U");
  for (const { id: method } of TM_METHODS) {
    const settings = { ...DEFAULT_TM, method };
    assert.equal(meltingTemp(withU, settings), meltingTemp(dna, settings));
    assert.equal(meltingTemp(withU + "N", settings), null);
  }
  for (const template of [dna, reverseComplement(dna)]) {
    const sites = findBindingSites(dna, template, false);
    assert.equal(sites.length, 1);
    const target = template.replaceAll("T", "u");
    assert.deepEqual(findBindingSites(withU, template, false), sites);
    assert.deepEqual(findBindingSites(dna, target, false), sites);
    assert.equal(countBindingSites(withU, target, false), sites.length);
    assert.deepEqual(tailMatches(withU, target, false), tailMatches(dna, template, false));
    assert.deepEqual(primerReport(withU, dna.length, target, false).checks, primerReport(dna, dna.length, template, false).checks);
  }
});

test("consequence details use DNA letters and retain ambiguity on the reverse strand", () => {
  const change: Difference = { kind: "substitution", refPos: 0, refBases: "T", readBases: "C", readPos: 0, quality: 40, confident: true };
  const cds = { start: 0, end: 2, type: "CDS", strand: -1 };
  const result = consequenceIn(cds, change, "uUC");
  assert.deepEqual(result, consequenceIn(cds, change, "TTC"));
  assert.equal(result.label, "silent (E1)");
  assert.equal(result.detail, "GAA→GAG");
  const ambiguous = consequenceIn(cds, change, "Ury");
  assert.equal(ambiguous.detail, "RYA→RYG");
  assert.equal(ambiguous.label, "ambiguous codon 1");
  assert.equal(translateCodon("RYG"), "X");
  const forward = { ...cds, strand: 1 };
  assert.deepEqual(consequenceIn(forward, change, "uUC"), consequenceIn(forward, change, "TTC"));
});

test("ORFs and reverse frame boundaries recognise U and follow amber suppression", () => {
  const opts = { starts: ["ATG"], minCodons: 1 };
  const expected = findOrfs("ATGAAATAA", false, opts);
  assert.equal(expected.length, 1);
  assert.deepEqual(findOrfs("AuGAAAUAA", false, opts), expected);
  const first = { start: 3, end: 5, strand: -1 };
  const second = { start: 0, end: 2, strand: -1 };
  const chains = () => frameChains([first, second], "AAACuA", false);
  assert.deepEqual(chains(), [[first], [second]]);
  useAmberSuppression(true);
  try {
    assert.deepEqual(chains(), [[first, second]]);
  } finally {
    useAmberSuppression(false);
  }
});
