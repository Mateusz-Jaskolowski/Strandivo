// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { complementBase, dnaUpper } from "./dna.ts";
import { codingPositions, isCoding, translateCodon } from "./genetics.ts";
import { proteinProperties, type ProteinProperties } from "./proteinProperties.ts";
import { mergeRanges } from "./selection.ts";
import type { Range, SeqData, SeqFeature } from "./seqdata.ts";

export interface CodonRef {
  feature: string;
  /** Residue number, from 1. */
  index: number;
}

export interface CodonSelection {
  picks: CodonRef[];
  /** The last ordinary or additive click; Shift keeps this fixed. */
  anchor: CodonRef;
}

export const sameCodon = (a: CodonRef, b: CodonRef) => a.feature === b.feature && a.index === b.index;

/** Whole residues between two ends, in their CDS's reading order. */
function between(from: CodonRef, to: CodonRef): CodonRef[] {
  if (from.feature !== to.feature) return [to];
  const lo = Math.min(from.index, to.index);
  return Array.from({ length: Math.abs(from.index - to.index) + 1 }, (_, i) => ({ feature: to.feature, index: lo + i }));
}

/** Click, toggle, Shift-click, or drag; a drag always includes its starting codon. */
export function pickCodons(previous: CodonSelection | undefined, to: CodonRef, add: boolean, extend: boolean, dragFrom?: CodonRef): CodonSelection {
  const anchor = extend && previous?.anchor.feature === to.feature ? previous.anchor : dragFrom ?? to;
  const span = between(anchor, to);
  if (add && !extend && !dragFrom) {
    const found = previous?.picks.some(p => sameCodon(p, to));
    return { anchor: to, picks: found ? previous!.picks.filter(p => !sameCodon(p, to)) : [...(previous?.picks ?? []), to] };
  }
  const kept = add ? previous?.picks ?? [] : [];
  const keys = new Set(kept.map(p => `${p.feature}:${p.index}`));
  return { anchor, picks: [...kept, ...span.filter(p => !keys.has(`${p.feature}:${p.index}`))] };
}

/** The actual coding bases, including codons split by an intron or the origin. */
export function codonRanges(data: SeqData, selection: CodonSelection): Range[] {
  const positions = new Map<string, number[]>();
  const ranges: Range[] = [];
  for (const p of selection.picks) {
    let ps = positions.get(p.feature);
    if (!ps) {
      const f = data.features.find(f => f.id === p.feature);
      if (!f) continue;
      ps = codingPositions(f, data.sequence.length);
      positions.set(p.feature, ps);
    }
    if (p.index < 1 || p.index * 3 > ps.length) continue;
    for (const at of ps.slice((p.index - 1) * 3, p.index * 3)) ranges.push({ start: at, end: at });
  }
  return mergeRanges(ranges, data.sequence.length, data.circular);
}

interface ResolvedCodon {
  feature: SeqFeature;
  index: number;
  aa: string;
}

/**
 * Resolves and translates distinct valid picked CDS codons in selection order.
 * Shared by `selectedAminoAcidCount` and `selectedCodonProtein` so status-bar counts
 * and Selection inspector properties always agree.
 */
function resolvePickedCodons(data: SeqData, selection: CodonSelection | undefined, amberAsQ?: boolean): ResolvedCodon[] {
  if (!selection?.picks.length || !data.sequence.length) return [];
  const cached = new Map<string, { feature: SeqFeature; positions: number[]; reverse: boolean } | null>();
  const seen = new Set<string>();
  const resolved: ResolvedCodon[] = [];
  for (const p of selection.picks) {
    if (!Number.isInteger(p.index) || p.index < 1) continue;
    const key = `${p.feature}:${p.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let info = cached.get(p.feature);
    if (info === undefined) {
      const f = data.features.find(f => f.id === p.feature);
      info = f && isCoding(f) ? { feature: f, positions: codingPositions(f, data.sequence.length), reverse: f.strand === -1 } : null;
      cached.set(p.feature, info);
    }
    if (!info || p.index * 3 > info.positions.length) continue;
    const start = (p.index - 1) * 3;
    let triplet = "";
    let inBounds = true;
    for (let i = 0; i < 3; i++) {
      const pos = info.positions[start + i];
      if (pos < 0 || pos >= data.sequence.length) {
        inBounds = false;
        break;
      }
      const base = data.sequence[pos];
      triplet += info.reverse ? complementBase(base) : base;
    }
    if (!inBounds) continue;
    const aa = amberAsQ === undefined ? translateCodon(triplet) : dnaUpper(triplet) === "TAG" ? (amberAsQ ? "Q" : "*") : translateCodon(triplet);
    resolved.push({ feature: info.feature, index: p.index, aa });
  }
  return resolved;
}

/**
 * Number of amino acids in the picked codons, excluding stop codons (`*`).
 * Returns null when no valid codons are selected (ordinary base selections, whole-feature
 * clicks, or picks whose feature was deleted or truncated out of range).
 */
export function selectedAminoAcidCount(data: SeqData, selection: CodonSelection | undefined, amberAsQ?: boolean): number | null {
  const resolved = resolvePickedCodons(data, selection, amberAsQ);
  if (!resolved.length) return null;
  let count = 0;
  for (const r of resolved) if (r.aa !== "*") count++;
  return count;
}

export interface ContiguousCodonProtein {
  feature: SeqFeature;
  /** 1-based first selected CDS residue. */
  startResidue: number;
  /** 1-based last selected CDS residue. */
  endResidue: number;
  /** Translated amino acids in CDS reading order, including `*` if selected. */
  sequence: string;
  /** Portion of `sequence` up to the first `*`, matching what `proteinProperties` calculates on. */
  chain: string;
  properties: ProteinProperties;
  /** 1-based CDS residue number of an internal stop (`earlyStop`), or null. */
  stopResidue: number | null;
  startsWithStop: boolean;
  endsWithStop: boolean;
}

export interface SelectedCodonProtein {
  /** Distinct valid picked codons excluding `*` (identical to `selectedAminoAcidCount`). */
  aaCount: number;
  /** Non-null only when all distinct valid picks belong to one CDS and form a single contiguous residue span. */
  contiguous: ContiguousCodonProtein | null;
}

/**
 * Translates valid picked codons and calculates protein properties (mass, ε280) when all
 * distinct valid picks belong to one CDS and form a single contiguous residue span.
 * Returns null when no valid CDS codon picks exist.
 */
export function selectedCodonProtein(data: SeqData, selection: CodonSelection | undefined, amberAsQ?: boolean): SelectedCodonProtein | null {
  const resolved = resolvePickedCodons(data, selection, amberAsQ);
  if (!resolved.length) return null;
  let aaCount = 0;
  for (const r of resolved) if (r.aa !== "*") aaCount++;

  const firstFeature = resolved[0].feature;
  let contiguous: ContiguousCodonProtein | null = null;
  if (resolved.every(r => r.feature.id === firstFeature.id)) {
    const ordered = [...resolved].sort((a, b) => a.index - b.index);
    const startResidue = ordered[0].index;
    if (ordered.every((r, i) => r.index === startResidue + i)) {
      const endResidue = ordered[ordered.length - 1].index;
      const sequence = ordered.map(r => r.aa).join("");
      const stop = sequence.indexOf("*");
      const chain = stop < 0 ? sequence : sequence.slice(0, stop);
      const properties = proteinProperties(sequence);
      const stopResidue = properties.earlyStop !== null ? startResidue + properties.earlyStop - 1 : null;
      contiguous = {
        feature: firstFeature,
        startResidue,
        endResidue,
        sequence,
        chain,
        properties,
        stopResidue,
        startsWithStop: sequence.startsWith("*"),
        endsWithStop: sequence.endsWith("*")
      };
    }
  }
  return { aaCount, contiguous };
}
