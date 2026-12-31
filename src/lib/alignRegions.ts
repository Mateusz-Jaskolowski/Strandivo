// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Protein-region bars for the Reads tab's alignment header: maps each CDS's protein
// regions onto the gapped alignment's columns and packs them into lanes. Pure, so it is
// unit-tested in plain Node.

import type { AlignmentLayout } from "./alignLayout.ts";
import { regionColor, regionSpans, regionTextColor, regionsOf, type ProteinRegion } from "./regions.ts";
import { pieces, type SeqData, type SeqFeature } from "./seqdata.ts";

export interface AlignmentRegionBar {
  /** Owning CDS feature id. */
  featureId: string;
  /** Owning CDS feature name. */
  featureName: string;
  /** Index of this region in `regionsOf(feature)`. */
  regionIndex: number;
  /** Region name shown inside the bar. */
  name: string;
  /** Inclusive start and end columns in the alignment layout. */
  c0: number;
  c1: number;
  /** Zero-based lane index. */
  lane: number;
  /** Bar fill colour (`regionColor`). */
  fill: string;
  /** Contrasting label colour (`regionTextColor`). */
  text: string;
}

export interface AlignmentRegionLayout {
  bars: AlignmentRegionBar[];
  lanes: number;
}

const isCds = (f: SeqFeature) => f.type.toUpperCase() === "CDS";

const overlaps = (a: { c0: number; c1: number }, b: { c0: number; c1: number }) => a.c0 <= b.c1 && b.c0 <= a.c1;

/** True when at least one CDS carries a protein region with bases in this sequence. */
export function hasDrawableRegions(data: Pick<SeqData, "sequence" | "features">): boolean {
  const n = data.sequence.length;
  if (!n) return false;
  for (const f of data.features) {
    if (!isCds(f)) continue;
    for (const r of regionsOf(f)) {
      if (regionSpans(f, r, n).length > 0) return true;
    }
  }
  return false;
}

/**
 * Maps every CDS's protein regions onto the alignment's columns and stacks them into lanes.
 * Origin-crossing spans are split into sequence-ordered pieces before mapping inclusive
 * endpoints through `columnOf`, so leading insertions before base 0 are never included.
 * Returns empty bars when the alignment no longer matches the reference's length.
 */
export function layoutAlignmentRegions(
  data: Pick<SeqData, "sequence" | "features">,
  layout: Pick<AlignmentLayout, "columnOf">
): AlignmentRegionLayout {
  const n = data.sequence.length;
  if (!n || n !== layout.columnOf.length - 1) return { bars: [], lanes: 0 };

  interface RegionEntry {
    featureId: string;
    featureName: string;
    regionIndex: number;
    name: string;
    fill: string;
    text: string;
    depth: number;
    order: number;
    cols: { c0: number; c1: number }[];
    firstC0: number;
    span: number;
  }

  const entries: RegionEntry[] = [];
  let order = 0;

  for (const f of data.features) {
    if (!isCds(f)) continue;
    const regions = regionsOf(f);
    if (!regions.length) continue;
    const byId = new Map(regions.filter(r => r.id).map(r => [r.id!, r]));
    const depthOf = (r: ProteinRegion): number => {
      const seen = new Set<ProteinRegion>([r]);
      let depth = 0;
      let parent = r.parentId ? byId.get(r.parentId) : undefined;
      while (parent && !seen.has(parent) && parent.start <= r.start && parent.end >= r.end) {
        seen.add(parent);
        depth++;
        parent = parent.parentId ? byId.get(parent.parentId) : undefined;
      }
      return depth;
    };

    regions.forEach((region, regionIndex) => {
      const spans = regionSpans(f, region, n);
      if (!spans.length) return;
      const cols: { c0: number; c1: number }[] = [];
      for (const span of spans) {
        for (const part of pieces(span, n)) {
          const c0 = layout.columnOf[part.start];
          const c1 = layout.columnOf[part.end];
          if (c0 === undefined || c1 === undefined || c0 > c1) continue;
          cols.push({ c0, c1 });
        }
      }
      if (!cols.length) return;
      cols.sort((a, b) => a.c0 - b.c0 || a.c1 - b.c1);
      entries.push({
        featureId: f.id,
        featureName: f.name,
        regionIndex,
        name: region.name,
        fill: regionColor(region),
        text: regionTextColor(region),
        depth: depthOf(region),
        order: order++,
        cols,
        firstC0: cols[0].c0,
        span: cols.reduce((sum, x) => sum + (x.c1 - x.c0 + 1), 0)
      });
    });
  }

  if (!entries.length) return { bars: [], lanes: 0 };

  // Wider and outer regions take earlier lanes; related spliced or origin-split pieces
  // share one lane without blocking unrelated regions in between.
  entries.sort((a, b) => a.firstC0 - b.firstC0 || b.span - a.span || a.depth - b.depth || a.order - b.order);

  const occupied: { c0: number; c1: number }[][] = [];
  const bars: AlignmentRegionBar[] = [];
  for (const entry of entries) {
    let lane = occupied.findIndex(intervals => entry.cols.every(p => intervals.every(u => !overlaps(p, u))));
    if (lane < 0) {
      lane = occupied.length;
      occupied.push([]);
    }
    occupied[lane].push(...entry.cols);
    for (const { c0, c1 } of entry.cols) {
      bars.push({
        featureId: entry.featureId,
        featureName: entry.featureName,
        regionIndex: entry.regionIndex,
        name: entry.name,
        c0,
        c1,
        lane,
        fill: entry.fill,
        text: entry.text
      });
    }
  }

  bars.sort((a, b) => a.lane - b.lane || a.c0 - b.c0 || a.c1 - b.c1);
  return { bars, lanes: occupied.length };
}
