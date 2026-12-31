// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { hasDrawableRegions, layoutAlignmentRegions } from "./alignRegions.ts";
import { columnOfReferencePosition } from "./msa.ts";
import { formatRegion, regionColor, regionTextColor, REGIONS_QUALIFIER, type ProteinRegion } from "./regions.ts";
import type { SeqData, SeqFeature } from "./seqdata.ts";

function makeRegion(over: Partial<ProteinRegion> & { name: string; start: number; end: number }): ProteinRegion {
  return {
    kind: "Domain",
    accession: "",
    sourceStart: over.start,
    sourceEnd: over.end,
    predicted: false,
    ...over
  };
}

function makeCds(over: Partial<SeqFeature> & { id: string; start: number; end: number }, regions: ProteinRegion[] = []): SeqFeature {
  return {
    name: over.id,
    type: "CDS",
    strand: 1,
    raw: {},
    ...over,
    notes: {
      ...(over.notes ?? {}),
      ...(regions.length ? { [REGIONS_QUALIFIER]: regions.map(formatRegion) } : {})
    }
  };
}

function seqData(sequence: string, features: SeqFeature[], circular = true): SeqData {
  return { name: "pTest", description: "", circular, sequence, features, primers: [], sources: [] };
}

function layoutFromGapped(gappedReference: string) {
  return { columnOf: columnOfReferencePosition(gappedReference) };
}

test("maps regions across gapped reference insertions before base 0, before, inside, and after a region", () => {
  // 30 bp reference: 10 codons.
  const ref = "ATG" + "GCT".repeat(8) + "TAA";
  // Insertions:
  // - 2 bases before ref base 0 -> columnOf[0] = 2
  // - 3 bases between ref 5 and ref 6 (right before residue 3: bases 6..8)
  // - 4 bases between ref 7 and ref 8 (inside residue 3..5: bases 6..14)
  // - 2 bases between ref 14 and ref 15 (right after residue 5: bases 6..14)
  // - 1 base after ref 29
  const gapped =
    "--" +
    ref.slice(0, 6) +
    "---" +
    ref.slice(6, 8) +
    "----" +
    ref.slice(8, 15) +
    "--" +
    ref.slice(15) +
    "-";
  const L = layoutFromGapped(gapped);
  const r = makeRegion({ name: "Core", start: 3, end: 5, color: "#4F8FBA" });
  const data = seqData(ref, [makeCds({ id: "cds1", name: "GeneA", start: 0, end: 29 }, [r])]);

  const laid = layoutAlignmentRegions(data, L);
  assert.equal(laid.lanes, 1);
  assert.equal(laid.bars.length, 1);
  const [bar] = laid.bars;
  assert.equal(bar.featureId, "cds1");
  assert.equal(bar.featureName, "GeneA");
  assert.equal(bar.regionIndex, 0);
  assert.equal(bar.name, "Core");
  assert.equal(bar.lane, 0);
  assert.equal(bar.fill, regionColor(r));
  assert.equal(bar.text, regionTextColor(r));
  // Residue 3 starts at ref base 6; residue 5 ends at ref base 14.
  // Insertions before base 0 and before base 6 are excluded; 4-bp insertion inside is spanned;
  // 2-bp insertion after base 14 is excluded.
  assert.equal(bar.c0, L.columnOf[6]);
  assert.equal(bar.c1, L.columnOf[14]);
  assert.equal(bar.c0, 2 + 6 + 3);
  assert.equal(bar.c1, 2 + 14 + 3 + 4);
  assert.ok(bar.c1 < L.columnOf[15] - 2);
});

test("maps reverse-strand CDS and honours /codon_start", () => {
  // 24 bp reference. Reverse CDS covers bases 3..21 (19 bp) with /codon_start=2:
  // coding positions walk from 21 down to 3, skipping the first base (21), so
  // residue 1 = [20, 19, 18], residue 2 = [17, 16, 15], residue 3 = [14, 13, 12], ...
  const ref = "ACGT".repeat(6);
  const gapped = "-" + ref.slice(0, 16) + "--" + ref.slice(16);
  const L = layoutFromGapped(gapped);
  const r1 = makeRegion({ name: "N-term", start: 1, end: 2 });
  const r2 = makeRegion({ name: "C-term", start: 4, end: 5 });
  const cds = makeCds({ id: "rev", start: 3, end: 21, strand: -1, notes: { codon_start: "2" } }, [r1, r2]);
  const laid = layoutAlignmentRegions(seqData(ref, [cds]), L);

  assert.equal(laid.lanes, 1);
  assert.equal(laid.bars.length, 2);
  // Sorted by c0 ascending: r2 (residues 4..5 -> bases 6..11) comes before r1 (residues 1..2 -> bases 15..20).
  const [bar2, bar1] = laid.bars;
  assert.equal(bar2.name, "C-term");
  assert.equal(bar2.c0, L.columnOf[6]);
  assert.equal(bar2.c1, L.columnOf[11]);
  assert.equal(bar1.name, "N-term");
  assert.equal(bar1.c0, L.columnOf[15]);
  assert.equal(bar1.c1, L.columnOf[20]);
});

test("keeps spliced exons as separate bars on the same lane across an intron", () => {
  // Exon 1: 3..11 (9 bp, 3 codons), intron: 12..23 (12 bp), Exon 2: 24..35 (12 bp, 4 codons).
  const ref = "ATG" + "GCT".repeat(12);
  const L = layoutFromGapped(ref);
  const spanning = makeRegion({ name: "SplitDomain", start: 2, end: 5, color: "#D99049" });
  const cds = makeCds(
    { id: "spliced", start: 3, end: 35, locations: [{ start: 3, end: 11 }, { start: 24, end: 35 }] },
    [spanning]
  );
  const laid = layoutAlignmentRegions(seqData(ref, [cds], false), L);

  assert.equal(laid.lanes, 1);
  assert.equal(laid.bars.length, 2);
  // Residue 2..3 -> exon 1 bases 6..11; residue 4..5 -> exon 2 bases 24..29.
  assert.deepEqual(
    laid.bars.map(b => ({ name: b.name, c0: b.c0, c1: b.c1, lane: b.lane, fill: b.fill })),
    [
      { name: "SplitDomain", c0: 6, c1: 11, lane: 0, fill: "#D99049" },
      { name: "SplitDomain", c0: 24, c1: 29, lane: 0, fill: "#D99049" }
    ]
  );
});

test("splits origin-crossing CDS and region via pieces, starting second piece at columnOf[0] (not 0)", () => {
  // Circular 30 bp sequence. CDS crosses origin: start 24, end 11 (18 bp = 6 codons):
  // res 1: 24..26, res 2: 27..29, res 3: 0..2, res 4: 3..5, res 5: 6..8, res 6: 9..11.
  const ref = "ATG".repeat(10);
  // 3 insertion columns BEFORE ref base 0, and 2 insertion columns AFTER ref base 29.
  const gapped = "---" + ref + "--";
  const L = layoutFromGapped(gapped);
  assert.equal(L.columnOf[0], 3);
  assert.equal(L.columnOf[29], 32);
  assert.equal(L.columnOf[30], 35); // end sentinel

  // Region spanning residues 2..4 crosses the origin: 27..29 and 0..5.
  const wrapRegion = makeRegion({ name: "OriginSpan", start: 2, end: 4, color: "#58A68C" });
  // Non-overlapping region in the middle of the plasmid (res 1 of another CDS at 12..20)
  // should share lane 0 with the origin-crossing region rather than being blocked by a bounding box.
  const midRegion = makeRegion({ name: "Mid", start: 1, end: 2 });
  const cdsWrap = makeCds({ id: "wrap", start: 24, end: 11 }, [wrapRegion]);
  const cdsMid = makeCds({ id: "mid", start: 12, end: 20 }, [midRegion]);

  const laid = layoutAlignmentRegions(seqData(ref, [cdsWrap, cdsMid], true), L);
  assert.equal(laid.lanes, 1);
  const originBars = laid.bars.filter(b => b.name === "OriginSpan");
  assert.equal(originBars.length, 2);
  // Second piece starts at L.columnOf[0] (3), NOT column 0!
  assert.deepEqual(
    originBars.map(b => ({ c0: b.c0, c1: b.c1, lane: b.lane })),
    [
      { c0: L.columnOf[0], c1: L.columnOf[5], lane: 0 },
      { c0: L.columnOf[27], c1: L.columnOf[29], lane: 0 }
    ]
  );
  assert.notEqual(originBars[0].c0, 0);
  // First piece ends at L.columnOf[29] (32), NOT L.columnOf[30] - 1 (34)!
  assert.equal(originBars[1].c1, 32);

  const midBar = laid.bars.find(b => b.name === "Mid")!;
  assert.equal(midBar.lane, 0);
  assert.equal(midBar.c0, L.columnOf[12]);
  assert.equal(midBar.c1, L.columnOf[17]);

  // Reverse-strand origin-crossing CDS: bases 5..0, 29..24 (12 bp = 4 codons).
  // Residues 2..3 cover bases 2..0 and 29..27 -> origin-crossing Range { start: 27, end: 2 }.
  const revWrap = makeCds({ id: "revWrap", start: 24, end: 5, strand: -1 }, [makeRegion({ name: "RevOrigin", start: 2, end: 3 })]);
  const revLaid = layoutAlignmentRegions(seqData(ref, [revWrap], true), L);
  assert.equal(revLaid.lanes, 1);
  assert.deepEqual(
    revLaid.bars.map(b => ({ name: b.name, c0: b.c0, c1: b.c1, lane: b.lane })),
    [
      { name: "RevOrigin", c0: L.columnOf[0], c1: L.columnOf[2], lane: 0 },
      { name: "RevOrigin", c0: L.columnOf[27], c1: L.columnOf[29], lane: 0 }
    ]
  );
});

test("packs nested regions and independent overlapping regions into separate lanes, touching regions share a lane", () => {
  const ref = "ATG" + "GCT".repeat(19); // 60 bp = 20 codons
  const L = layoutFromGapped(ref);
  const outer = makeRegion({ id: "p1", name: "IgDomain", start: 1, end: 12 });
  const childA = makeRegion({ id: "c1", parentId: "p1", name: "CDR1", start: 2, end: 4 });
  const childB = makeRegion({ id: "c2", parentId: "p1", name: "CDR2", start: 5, end: 7 }); // touches childA
  const overlap = makeRegion({ name: "Overlap", start: 10, end: 15 }); // independent overlap with outer
  const after = makeRegion({ name: "Tail", start: 16, end: 18 }); // touches overlap
  const cds = makeCds({ id: "cds1", start: 0, end: 59 }, [outer, childA, childB, overlap, after]);

  const laid = layoutAlignmentRegions(seqData(ref, [cds]), L);
  const byName = new Map(laid.bars.map(b => [b.name, b]));
  assert.equal(laid.lanes, 2);
  assert.equal(byName.get("IgDomain")!.lane, 0);
  assert.equal(byName.get("CDR1")!.lane, 1);
  assert.equal(byName.get("CDR2")!.lane, 1); // touches CDR1, shares lane 1
  assert.equal(byName.get("Overlap")!.lane, 1); // overlaps IgDomain on lane 0, fits on lane 1 after CDR2
  assert.equal(byName.get("Tail")!.lane, 0); // fits back on lane 0 after IgDomain
});

test("preserves same region names across different CDSs and ignores non-CDS features", () => {
  const ref = "ATG".repeat(20); // 60 bp
  const L = layoutFromGapped(ref);
  const r1 = makeRegion({ name: "TM1", start: 1, end: 3 });
  const r2 = makeRegion({ name: "TM1", start: 1, end: 3 });
  const cds1 = makeCds({ id: "cds1", name: "Copy1", start: 0, end: 23 }, [r1]);
  const cds2 = makeCds({ id: "cds2", name: "Copy2", start: 30, end: 53 }, [r2]);
  // Non-CDS feature carrying a stray /strandivo_regions qualifier must be ignored.
  const nonCds: SeqFeature = {
    id: "misc1",
    name: "NotACds",
    type: "misc_feature",
    start: 0,
    end: 59,
    strand: 1,
    notes: { [REGIONS_QUALIFIER]: [formatRegion(makeRegion({ name: "Ignored", start: 1, end: 5 }))] },
    raw: {}
  };

  const data = seqData(ref, [cds1, cds2, nonCds]);
  assert.equal(hasDrawableRegions(data), true);
  const laid = layoutAlignmentRegions(data, L);
  assert.equal(laid.lanes, 1);
  assert.equal(laid.bars.length, 2);
  assert.deepEqual(
    laid.bars.map(b => ({ featureId: b.featureId, featureName: b.featureName, name: b.name, c0: b.c0, c1: b.c1 })),
    [
      { featureId: "cds1", featureName: "Copy1", name: "TM1", c0: 0, c1: 8 },
      { featureId: "cds2", featureName: "Copy2", name: "TM1", c0: 30, c1: 38 }
    ]
  );

  // Only non-CDS feature -> no drawable regions.
  assert.equal(hasDrawableRegions(seqData(ref, [nonCds])), false);
  assert.deepEqual(layoutAlignmentRegions(seqData(ref, [nonCds]), L), { bars: [], lanes: 0 });
});

test("returns empty for documents with no regions, out-of-range regions, or stale alignments", () => {
  const ref = "ATG".repeat(10); // 30 bp
  const L = layoutFromGapped(ref);

  // No regions at all.
  const plain = seqData(ref, [makeCds({ id: "cds1", start: 0, end: 29 })]);
  assert.equal(hasDrawableRegions(plain), false);
  assert.deepEqual(layoutAlignmentRegions(plain, L), { bars: [], lanes: 0 });

  // Region beyond the CDS's coding bases -> not drawable.
  const outOfRange = seqData(ref, [makeCds({ id: "cds1", start: 0, end: 8 }, [makeRegion({ name: "Far", start: 20, end: 25 })])]);
  assert.equal(hasDrawableRegions(outOfRange), false);
  assert.deepEqual(layoutAlignmentRegions(outOfRange, L), { bars: [], lanes: 0 });

  // Empty sequence.
  assert.equal(hasDrawableRegions(seqData("", [])), false);

  // Stale alignment: reference was edited so length !== columnOf.length - 1.
  const valid = seqData(ref, [makeCds({ id: "cds1", start: 0, end: 29 }, [makeRegion({ name: "Dom", start: 1, end: 4 })])]);
  assert.equal(hasDrawableRegions(valid), true);
  assert.deepEqual(layoutAlignmentRegions(valid, layoutFromGapped(ref.slice(0, 27))), { bars: [], lanes: 0 });
  assert.deepEqual(layoutAlignmentRegions(valid, layoutFromGapped(ref + "AAA")), { bars: [], lanes: 0 });
});
