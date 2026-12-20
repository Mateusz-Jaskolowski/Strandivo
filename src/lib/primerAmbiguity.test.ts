// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { alignPrimer, basesMatch } from "./primerAlign.ts";
import { countBindingSites, findBindingSites, findPartialOffTargetSites, placeEdited, primerReport, tailMatches } from "./primers.ts";
import { reverseComplement } from "./dna.ts";
import { libraryHits } from "./library.ts";
import { allProducts } from "./pcr.ts";

const exact = "ACGTCAGTACGATCGTAGCTAGCA";
const replace = (s: string, i: number, c: string) => s.slice(0, i) + c + s.slice(i + 1);
const ambiguous = replace(exact, 15, "N");
const own = { start: 0, end: 23, strand: 1 as const };

test("DS08 reports one location for both strands while keeping each directional match", () => {
  const bases = "TTTAAATTTAAATTTAAA";
  const template = "CGC" + bases + "GCG";
  for (const circular of [false, true]) {
    const text = circular ? template.slice(12) + template.slice(0, 12) : template;
    const start = circular ? 15 : 3;
    const end = circular ? 8 : 20;
    const site = { start, end, strand: 1 as const };
    const alignment = alignPrimer({ ...site, bases }, text);
    const report = primerReport(bases, alignment, text, circular, null, site);
    assert.deepEqual(report.siteList.map(s => [s.start, s.end, s.strand]), [[start, end, 1], [start, end, -1]]);
    assert.equal(report.sites, 2);
    assert.equal(countBindingSites(bases, text, circular), 2);
    assert.equal(report.siteSummary, "1 location, both strands");
    assert.ok(report.checks.some(c => c.level === "warn" && c.text === "1 location, both strands."));
  }
  const repeated = primerReport(bases, bases.length, template + template, false);
  assert.equal(repeated.siteSummary, "2 locations (4 matches)");
  const possible = primerReport(bases, bases.length, template.replace("T", "N"), false);
  assert.equal(possible.siteSummary, "1 location, both strands (2 possible matches)");
});

test("A02 keeps all 24 positions and reports one possible site with or without an annotation", () => {
  const alignment = alignPrimer({ ...own, bases: ambiguous }, exact);
  assert.equal(alignment.paired, 24);
  for (const r of [primerReport(ambiguous, 24, exact, false), primerReport(ambiguous, alignment, exact, false, null, own)]) {
    assert.equal(r.sites, 1);
    assert.equal(r.possibleSites, 1);
    assert.equal(r.siteList.length, 1);
    const [s] = r.siteList;
    assert.deepEqual([s.start, s.end, s.strand, s.length, s.mismatches, s.possible, s.tm], [0, 23, 1, 24, 0, true, null]);
    assert.ok(r.checks.some(c => c.short === "Possible site" && c.level === "warn"));
    assert.ok(r.checks.some(c => c.short === "Not ACGT"));
    assert.ok(!r.checks.some(c => /Binds once|Doesn't bind/.test(c.text)));
  }
  const shortened = exact.slice(0, 15) + exact.slice(16);
  assert.deepEqual(findBindingSites(ambiguous, shortened, false), []);
});

test("search agrees with alignment for each pair of IUPAC letters at the last position", () => {
  const letters = "ACGTURYSWKMBDHVN";
  for (const p of letters) for (const t of letters) {
    const primer = replace(exact, 23, p.toLowerCase());
    const template = replace(exact, 23, t);
    const hits = findBindingSites(primer, template, false);
    assert.equal(hits.length, Number(basesMatch(p, t)), p + t);
    assert.equal(countBindingSites(primer, template, false), hits.length);
    if (hits.length) assert.equal(hits[0].possible, /[^ACGTU]/.test(p + t));
  }
});

test("ambiguity in the seed or extension preserves coordinates on either strand across the origin", () => {
  for (const i of [0, 5, 15, 23]) for (const strand of [1, -1]) {
    const p = replace(exact, i, "n");
    const t = strand === 1 ? exact : reverseComplement(exact);
    const wrapped = t.slice(12) + t.slice(0, 12);
    const hits = findBindingSites(p, wrapped, true);
    assert.equal(countBindingSites(p, wrapped, true), hits.length);
    assert.deepEqual(hits.map(s => [s.start, s.end, s.strand, s.length, s.possible]), [[12, 11, strand, 24, true]]);
    assert.deepEqual(findBindingSites(p, wrapped, false), []);
    assert.deepEqual(tailMatches(p, wrapped, true), [{ start: 12, end: 11, strand, length: 24, possible: true }]);
  }
});

test("possible sites do not move a stored primer or displace a definite match", () => {
  const text = ambiguous + exact;
  const sites = findBindingSites(exact, text, false);
  assert.deepEqual(sites.map(s => [s.start, s.possible]), [[24, false], [0, true]]);
  const report = primerReport(exact, 24, text, false);
  assert.equal(report.sites, 2);
  assert.equal(report.possibleSites, 1);
  assert.equal(report.siteSummary, "2 locations (1 definite match, 1 possible)");
  assert.ok(report.checks.some(c => c.text.includes("1 possible")));
  assert.equal(placeEdited({ ...own, end: 5 }, ambiguous, exact, false), null);
  assert.equal(placeEdited(own, ambiguous, exact, false)?.how, "kept");
  const [hit] = libraryHits([{ id: "a", name: "a", notes: "", bases: exact }], text, false);
  assert.deepEqual(hit.sites, sites);
  const a = { name: "a", bases: ambiguous };
  const b = { name: "b", bases: exact };
  const template = exact + reverseComplement(exact);
  assert.deepEqual(allProducts(template, false, a, a), []);
  assert.ok(allProducts(template, false, b, b).length);
});

test("a stored site missed by the search keeps its uncertainty and is counted once", () => {
  const bases = replace(replace(exact, 13, "A"), 14, "N");
  const alignment = alignPrimer({ ...own, bases }, exact);
  const report = primerReport(bases, alignment, exact, false, null, own);
  assert.equal(report.siteList.length, 0);
  assert.equal(report.sites, 1);
  assert.equal(report.siteSummary, "1 possible site");
  assert.equal(report.possibleSites, 1);
  assert.ok(report.checks.some(c => c.short === "Possible site"));
});

test("ambiguity in a separate tail does not turn a definite site into a possible one", () => {
  const p = ambiguous + exact;
  const report = primerReport(p, 24, exact, false);
  assert.equal(report.possibleSites, 0);
  assert.equal(report.tm, primerReport(exact, 24, exact, false).tm);
  assert.equal(report.tmFull, null);
  assert.ok(report.checks.some(c => c.short === "Possible tail match"));
});

test("exact partial matches cannot bridge an ambiguous position and tails do not collapse", () => {
  const run = "GCGCGCGCGCGCGC";
  const p = run.slice(0, 8) + "N" + run.slice(8);
  assert.deepEqual(findPartialOffTargetSites(p, run, false, [], null), []);
  assert.deepEqual(tailMatches(ambiguous, exact.slice(0, 15) + exact.slice(16), false, 23), []);
  assert.deepEqual(findBindingSites("N".repeat(15), "A".repeat(10), true), []);
});
