// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Cloning simulation: cutting sequences into fragments with their ends, and joining the
// fragments by restriction and ligation, overlap assembly (Gibson, In-Fusion) or Golden
// Gate. Products are new linear or circular documents that carry every fragment's
// features and primers. Pure functions.

import { DEFAULT_DESIGN, designPair, type DesignOptions } from "./design.ts";
import { blockedSite, completeLinearCuts, digestSites, enzymeName, siteCuts } from "./enzymes.ts";
import type { DnaMethylation } from "./methylation.ts";
import { pcrProduct, productDocument } from "./pcr.ts";
import { DEFAULT_TM, findBindingSites, meltingTemp, TM_METHODS, type TmMethod } from "./primers.ts";
import { BLUNT_END as BLUNT, basesIn, clipRange, linearize, newId, rangeLength, reverseComplement, reverseComplementRange, reverseEnd, setOrigin, topStrandLength, validFragmentEnds, withoutStaleTranslations, type FragmentEnd, type Range, type SeqData } from "./seqdata.ts";

export type { FragmentEnd } from "./seqdata.ts";

export interface Fragment {
  /** Every base on either strand, written as the top strand, with what lies on it. Linear. */
  data: SeqData;
  left: FragmentEnd;
  right: FragmentEnd;
  /** Where it came from: first base on the source (0-based) and length. */
  source: { name: string; start: number; length: number; flipped: boolean };
}

/** Where an enzyme cuts: both strands' cuts as boundaries (top strand cut between top-1 and top). */
export interface Cut {
  enzyme: string;
  top: number;
  bottom: number;
}

const mod = (x: number, n: number) => ((x % n) + n) % n;
const lo = (c: Cut) => Math.min(c.top, c.bottom);
const hi = (c: Cut) => Math.max(c.top, c.bottom);

/**
 * Where the named enzymes cut, sorted along the sequence. On a circular sequence `top` is
 * 0…n-1 and `bottom` lies within an overhang's length of it (it may pass either end); on
 * a linear one, cuts whose overhang would reach past an end are left out. Given where the
 * DNA was grown, sites Dam or Dcm methylation blocks are left out too.
 */
export function cutsFor(sequence: string, circular: boolean, enzymes: string[], methylation?: DnaMethylation, ends?: SeqData["ends"]): Cut[] {
  return uniqueCuts(collectCuts(sequence, circular, enzymes, methylation, ends));
}

function uniqueCuts(cuts: Cut[]): Cut[] {
  const seen = new Set<string>();
  return cuts.filter(({ top, bottom }) => {
    const key = `${top}:${bottom}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => lo(a) - lo(b) || a.enzyme.localeCompare(b.enzyme));
}

function collectCuts(sequence: string, circular: boolean, enzymes: string[], methylation?: DnaMethylation, ends?: SeqData["ends"]): Cut[] {
  const n = sequence.length;
  const out: Cut[] = [];
  for (const h of digestSites(sequence, circular, enzymes)) {
    if (blockedSite(sequence, circular, h, methylation)) continue;
    for (const [top, bottom] of circular ? siteCuts(h) : completeLinearCuts(h, n, ends)) {
      out.push(circular
        ? { enzyme: h.enzyme, top: mod(top, n), bottom: mod(top, n) + bottom - top }
        : { enzyme: h.enzyme, top, bottom });
    }
  }
  return out;
}

function endAt(c: Cut, sequence: string): FragmentEnd {
  if (c.top === c.bottom) return { kind: "blunt", bases: "", enzyme: c.enzyme };
  const n = sequence.length;
  const r = { start: mod(lo(c), n), end: mod(hi(c) - 1, n) };
  return { kind: c.top < c.bottom ? "5'" : "3'", bases: basesIn(sequence, r).toUpperCase(), enzyme: c.enzyme };
}

/**
 * `length` bases from `start` as a linear document (circular sources: past the origin, even
 * round it again). A CDS cut into keeps the codons it had, and loses the /translation it
 * was imported with, which says what its bases were.
 */
function extract(d: SeqData, start: number, length: number): SeqData {
  const n = d.sequence.length;
  let x: SeqData = d;
  if (d.circular) {
    x = setOrigin(d, start);
    if (length < n) x = clipRange(x, { start: length, end: n - 1 });
    x = linearize(x);
    if (length > n) x = { ...x, sequence: x.sequence + x.sequence.slice(0, length - n) };
  } else {
    if (start + length < n) x = clipRange(x, { start: start + length, end: n - 1 });
    if (start > 0) x = clipRange(x, { start: 0, end: start - 1 });
  }
  return withoutStaleTranslations(d, { ...x, ends: undefined });
}

/** A stretch as a linear fragment, keeping any existing ends included in it. */
export function wholeFragment(d: SeqData, range: Range | null = null): Fragment {
  const n = d.sequence.length;
  const r = range ?? { start: 0, end: n - 1 };
  const length = rangeLength(r, n);
  const ends = validFragmentEnds(d);
  return {
    data: extract(d, r.start, length),
    left: r.start === 0 ? ends?.left ?? BLUNT : BLUNT,
    right: r.end === n - 1 ? ends?.right ?? BLUNT : BLUNT,
    source: { name: d.name, start: r.start, length, flipped: false }
  };
}

/** Assemble an existing molecule only when the chosen piece already has physical ends. */
export function existingFragment(d: SeqData, range: Range): Fragment | null {
  return !d.circular && range.start === 0 && range.end === d.sequence.length - 1 && d.sequence.length ? wholeFragment(d, range) : null;
}

/** The vector's remaining span after replacing a selection, or the whole circle from the cursor. */
export function vectorPcrRange(length: number, selection: Range | null, caret: number): Range | null {
  if (!length || (selection && rangeLength(selection, length) === length)) return null;
  return selection
    ? { start: mod(selection.end + 1, length), end: mod(selection.start - 1, length) }
    : { start: mod(caret, length), end: mod(caret - 1, length) };
}

export interface FragmentDigest {
  fragments: Fragment[];
  cut: boolean;
  problem?: string;
}

/** Sorted staggered cuts must leave duplex DNA between their overhangs. */
export function overlappingCuts(cuts: Cut[], circularLength?: number): boolean {
  if (!cuts.length) return false;
  const acrossOrigin = circularLength !== undefined && hi(cuts[cuts.length - 1]) >= lo(cuts[0]) + circularLength;
  return acrossOrigin || cuts.some((cut, i) => i > 0 && lo(cut) <= hi(cuts[i - 1]));
}

/**
 * The fragments the named enzymes cut a sequence into, in order along it. A circular
 * sequence cut once gives one fragment (it is opened up); one that isn't cut gives none.
 */
export function fragmentDigest(d: SeqData, enzymes: string[], methylation = d.methylation): FragmentDigest {
  const ends = validFragmentEnds(d);
  const cuts = cutsFor(d.sequence, d.circular, enzymes, methylation, ends);
  return fragmentsFromCuts(d, cuts, ends);
}

function fragmentsFromCuts(d: SeqData, cuts: Cut[], ends: SeqData["ends"]): FragmentDigest {
  const seq = d.sequence;
  const n = seq.length;
  if (!n || !cuts.length) return { fragments: n && !d.circular ? [wholeFragment(d)] : [], cut: false };
  if (overlappingCuts(cuts, d.circular ? n : undefined)) {
    return { fragments: [], cut: true, problem: "The cuts overlap on the two strands, so their fragments can’t be simulated." };
  }
  const out: Fragment[] = [];
  const add = (from: number, to: number, left: FragmentEnd, right: FragmentEnd) => {
    const start = d.circular ? mod(from, n) : from;
    out.push({ data: extract(d, start, to - from), left, right, source: { name: d.name, start, length: to - from, flipped: false } });
  };
  if (d.circular) {
    for (let i = 0; i < cuts.length; i++) {
      const j = (i + 1) % cuts.length;
      add(lo(cuts[i]), hi(cuts[j]) + (j <= i ? n : 0), endAt(cuts[i], seq), endAt(cuts[j], seq));
    }
  } else {
    for (let i = 0; i <= cuts.length; i++) {
      const prev = cuts[i - 1];
      const next = cuts[i];
      add(prev ? lo(prev) : 0, next ? hi(next) : n, prev ? endAt(prev, seq) : ends?.left ?? BLUNT, next ? endAt(next, seq) : ends?.right ?? BLUNT);
    }
  }
  return { fragments: out, cut: true };
}

export const digest = (d: SeqData, enzymes: string[], methylation?: DnaMethylation): Fragment[] => fragmentDigest(d, enzymes, methylation).fragments;

/** The fragment turned round: its ends swap and read on the other strand. */
export function flip(f: Fragment): Fragment {
  return { data: reverseComplementRange(f.data, null), left: reverseEnd(f.right), right: reverseEnd(f.left), source: { ...f.source, flipped: !f.source.flipped } };
}

/** Can a fragment ending in `right` be ligated to one starting with `left`? */
export function compatible(right: FragmentEnd, left: FragmentEnd): boolean {
  return right.kind === left.kind && right.bases === left.bases && !/[^ACGT]/.test(right.bases);
}

/** "EcoRI (5′ AATT)", "blunt", "BsaI (5′ AATG)". */
export function endLabel(e: FragmentEnd): string {
  const what = e.kind === "blunt" ? "blunt" : `${e.kind === "5'" ? "5′" : "3′"} ${e.bases}`;
  return e.enzyme ? `${e.enzyme} (${what})` : what;
}

/** The fragment's length in bases as stored: both strands' ends, which is more than its top strand where an end is staggered. */
export const fragmentLength = (f: Fragment) => f.data.sequence.length;

/**
 * Where a fragment's top strand lies on the sequence it was cut from (0-based, inclusive, and
 * across the origin when `end < start`) and how long it is: the numbers the Digest dialog gives
 * (`fragmentSpan` and `fragmentSize` in `src/lib/gel.ts`, which this file can't import) and the
 * ones to show for a fragment. `n` is the source's length.
 */
export function fragmentExtent(f: Fragment, n: number): { start: number; end: number; length: number } {
  const length = topStrandLength(f.data.sequence, f);
  const start = (f.source.start + (f.left.kind === "3'" ? f.left.bases.length : 0)) % n;
  return { start, end: (start + length - 1) % n, length };
}

/**
 * Names for pieces that no two share, so no two oligos do: the first keeps its name and a
 * later one with the same name becomes "name 2", "name 3" (counting its own occurrence),
 * skipping any name a piece already has. Names that already differ are left as they are.
 */
export function distinctNames(names: string[]): string[] {
  const taken = new Set(names);
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  return names.map(name => {
    const count = (counts.get(name) ?? 0) + 1;
    counts.set(name, count);
    if (!seen.has(name)) {
      seen.add(name);
      return name;
    }
    let k = count;
    let next = `${name} ${k}`.trim();
    while (taken.has(next)) next = `${name} ${++k}`.trim();
    taken.add(next);
    return next;
  });
}

// ---------- joining ----------

/** Where each piece lies in a product, and where the joins are. */
export interface Layout {
  pieces: { name: string; start: number; length: number; flipped: boolean }[];
  /** Joins as the first base of the shared stretch (overhang or overlap) and its length. */
  joins: { at: number; length: number }[];
}

/**
 * Joins fragments in order, each overlapping the next by `overlaps[i]` bases (an overhang
 * or an assembly overlap, written once in the product); when circular, the last joins the
 * first by `overlaps[last]`.
 */
export function joinFragments(parts: Fragment[], overlaps: number[], circular: boolean): { data: SeqData; layout: Layout } | null {
  const m = parts.length;
  if (!m || overlaps.length !== (circular ? m : m - 1)) return null;
  const incoming = (i: number) => i === 0 ? (circular ? overlaps[m - 1] : 0) : overlaps[i - 1];
  for (let i = 0; i < m; i++) {
    const seq = parts[i].data.sequence;
    const k = overlaps[i] ?? 0;
    if (!seq.length || !Number.isInteger(k) || k < 0 || incoming(i) + k > seq.length) return null;
    if (k && seq.slice(-k).toUpperCase() !== parts[(i + 1) % m].data.sequence.slice(0, k).toUpperCase()) return null;
  }
  const layout: Layout = { pieces: [], joins: [] };
  let sequence = "";
  const n = parts.reduce((sum, f) => sum + fragmentLength(f), 0) - overlaps.reduce((sum, k) => sum + k, 0);
  if (!n) return null;
  const data: SeqData = { ...parts[0].data, circular, features: [], primers: [], sources: [], sequence: "", ends: undefined, methylation: undefined };
  parts.forEach((f, i) => {
    const k = i === 0 ? 0 : overlaps[i - 1];
    const offset = sequence.length - k;
    const at = circular ? mod(offset, n) : offset;
    if (i > 0) layout.joins.push({ at, length: k });
    layout.pieces.push({ name: f.source.name, start: at, length: fragmentLength(f), flipped: f.source.flipped });
    sequence += f.data.sequence.slice(k);
    const position = (p: number) => circular ? mod(offset + p, n) : offset + p;
    const range = (r: Range) => ({ start: position(r.start), end: position(r.end) });
    const feature = (x: SeqData["features"][number]) => {
      const locations = x.locations?.map(range);
      return { ...x, ...range(x), locations, id: newId("f") };
    };
    data.features.push(...f.data.features.map(feature));
    data.sources.push(...f.data.sources.map(feature));
    data.primers.push(...f.data.primers.map(p => ({ ...p, ...range(p), id: newId("p") })));
  });
  if (circular) {
    layout.joins.push({ at: 0, length: overlaps[m - 1] });
  }
  data.sequence = sequence.slice(0, n);
  return { data, layout };
}

const overhangLength = (e: FragmentEnd) => (e.kind === "blunt" ? 0 : e.bases.length);

// ---------- restriction and ligation ----------

export interface Ligation {
  product: SeqData;
  /** The insert reads the other way round from how it was cut. */
  flipped: boolean;
  layout: Layout;
}

/** The backbone (the largest fragment) and the rest, for a vector cut with one or two enzymes. */
export const largest = (fs: Fragment[]): Fragment | null => fs.reduce<Fragment | null>((a, f) => (!a || fragmentLength(f) > fragmentLength(a) ? f : a), null);

/** Choose an insert automatically only if one fragment carries the whole selected region. */
export function fragmentWith(fs: Fragment[], region: Range, n: number): Fragment | null {
  if (!n) return null;
  const selected = rangeLength(region, n);
  const matching = fs.filter(({ source: { start, length } }) =>
    mod(region.start - start, n) + selected <= length
  );
  return matching.length === 1 ? matching[0] : null;
}

/** Every way an insert ligates into an opened vector (both orientations when the ends allow it). */
export function ligateInsert(backbone: Fragment, insert: Fragment): Ligation[] {
  const out: Ligation[] = [];
  for (const o of [insert, flip(insert)]) {
    if (!compatible(backbone.right, o.left) || !compatible(o.right, backbone.left)) continue;
    const joined = joinFragments([backbone, o], [overhangLength(o.left), overhangLength(backbone.left)], true);
    if (joined) out.push({ product: joined.data, flipped: o.source.flipped, layout: joined.layout });
  }
  return out;
}

/** Each enzyme selected to prepare a cloning input must make a complete cut. */
export function cloningDigest(data: SeqData, enzymes: string[], methylation?: DnaMethylation): FragmentDigest {
  if (!enzymes.length) return { fragments: [], cut: false };
  const named = [...new Set(enzymes.map(name => enzymeName(name) ?? name))];
  const ends = validFragmentEnds(data);
  const cuts = collectCuts(data.sequence, data.circular, named, methylation ?? data.methylation, ends);
  const cutBy = new Set(cuts.map(c => c.enzyme));
  const missing = named.filter(name => !cutBy.has(name));
  if (missing.length) {
    const name = data.name || "this sequence";
    return { fragments: [], cut: false, problem: `${missing.join(" and ")} ${missing.length === 1 ? "doesn't" : "don't"} cut ${name}.` };
  }
  return fragmentsFromCuts(data, uniqueCuts(cuts), ends);
}

/** Can the opened vector close on itself (same or blunt ends)? */
export const selfLigates = (backbone: Fragment) => compatible(backbone.right, backbone.left);

// ---------- overlap assembly: Gibson, In-Fusion ----------

/**
 * The bases a fragment brings to an overlap assembly. Single-stranded 3′ ends are trimmed
 * (the polymerase's proofreading removes them); 5′ overhangs are kept, since the strand
 * opposite them is rebuilt on the neighbour's overlap.
 */
export function assemblyBases(f: Fragment): Fragment {
  let data = f.data;
  let { left, right } = f;
  const n = data.sequence.length;
  if (right.kind === "3'") {
    data = clipRange(data, { start: n - right.bases.length, end: n - 1 });
    right = BLUNT;
  }
  if (left.kind === "3'") {
    data = clipRange(data, { start: 0, end: left.bases.length - 1 });
    left = BLUNT;
  }
  return data === f.data ? f : { ...f, data: withoutStaleTranslations(f.data, data), left, right };
}

/** The most bases of overlap an assembly looks for between neighbours (its own limit, not a method's). */
export const OVERLAP_SEARCH_MAX = 200;

/** The longest end of `a` (at least `min` bases, at most `max`) that `b` starts with, or 0. */
export function findOverlap(a: string, b: string, min: number, max = OVERLAP_SEARCH_MAX): number {
  const A = a.toUpperCase();
  const B = b.toUpperCase();
  for (let k = Math.min(max, A.length, B.length); k >= min; k--) if (A.endsWith(B.slice(0, k))) return k;
  return 0;
}

export interface OverlapMethod {
  /** Overlap added by primer tails. */
  overlap: number;
  /** Shortest overlap that counts as one already there. */
  minOverlap: number;
  /**
   * Split an overlap between two PCR pieces' primers (Gibson), or put it all on one of them
   * (In-Fusion): the later piece, or the insert when the other is the vector (the first piece).
   */
  split: boolean;
  /** Overlaps melting below this are flagged. */
  minTm: number;
  /**
   * How `minTm` is measured. A threshold only means something together with the method it
   * was set for: the published 48 °C for this chemistry is a Wallace-rule figure, and the
   * same overlap reads about 8 °C lower under nearest-neighbour. So the check names its own
   * method instead of following the Tm shown elsewhere, which Settings lets the user change.
   */
  tmMethod: TmMethod;
}

/** 20 bp overlaps, split across both primers when both pieces are amplified. */
export const GIBSON: OverlapMethod = { overlap: 20, minOverlap: 15, split: true, minTm: 48, tmMethod: "wallace" };
/** In-Fusion: 15 bp of each neighbour's end on the insert's primers. */
export const IN_FUSION: OverlapMethod = { overlap: 15, minOverlap: 15, split: false, minTm: 0, tmMethod: "wallace" };

/** The Tm of an assembly overlap, always by the method its threshold was set for. */
const overlapTm = (bases: string, method: OverlapMethod): number | null => meltingTemp(bases, { ...DEFAULT_TM, method: method.tmMethod });

export interface AssemblyInput {
  name: string;
  /** The piece as it is: an opened vector, a synthetic fragment, or the stretch PCR copies. */
  fragment: Fragment;
  /** Amplified by PCR from this stretch of the template: primers are designed, with any overlaps as tails. */
  pcr?: { template: SeqData; range: Range };
}

export interface AssemblyPrimer {
  name: string;
  /** 5′→3′: the tail in lower case, the part that binds in upper case. */
  bases: string;
  tail: number;
  tm: number;
  strand: 1 | -1;
}

export interface AssemblyJoin {
  /** Bases shared by the two neighbours, or "" where they don't overlap. */
  bases: string;
  tm: number | null;
  /** Made by primer tails (true) or already in the pieces (false). */
  designed: boolean;
}

/**
 * A join taken from bases the two neighbours already share. Sequence alone can't say
 * whether those bases are one shared stretch or one copy in each piece — a linker or a tag
 * at the end of one part and the start of the next looks exactly the same — so every one of
 * these is reported with both lengths and the user decides.
 */
export interface ReusedOverlap {
  /** Index of the piece on the left of the join. */
  index: number;
  left: string;
  right: string;
  bases: string;
  /** Length of the product as built, keeping one copy; null when no product was built. */
  merged: number | null;
  /** Length it would have with both copies kept; null when no product was built. */
  kept: number | null;
}

export interface AssemblyPlan {
  /** Each piece as it goes into the reaction (PCR pieces with their tails), with its primers. */
  pieces: { name: string; fragment: Fragment; primers: AssemblyPrimer[] }[];
  /** Between piece i and the next (and, circular, the last and the first). */
  joins: AssemblyJoin[];
  product: SeqData | null;
  layout: Layout | null;
  problems: string[];
  /** Worth reading before ordering, but not wrong: reused overlaps, mostly. */
  notes: string[];
  /** Joins built on bases the pieces already shared, in case a view wants to offer a choice. */
  reused: ReusedOverlap[];
}

/**
 * Plans an overlap assembly of pieces in order: neighbours that already share an overlap
 * are joined on it, others get one from tails on the primers of whichever is amplified.
 */
export function planAssembly(inputs: AssemblyInput[], method: OverlapMethod, circular = true, design: DesignOptions = DEFAULT_DESIGN): AssemblyPlan {
  const problems: string[] = [];
  const notes: string[] = [];
  const reused: ReusedOverlap[] = [];
  const m = inputs.length;
  // Pieces that share a name get distinct ones, for the report and for the primers named after them.
  const names = distinctNames(inputs.map(i => i.name));
  const prepared = inputs.map((i, k) => {
    const f = i.pcr ? i.fragment : assemblyBases(i.fragment);
    return { ...f, source: { ...f.source, name: names[k] } };
  });
  const seqs = prepared.map(f => f.data.sequence.toUpperCase());
  const tails = inputs.map(() => ({ forward: "", reverse: "" }));
  const lengths: (number | null)[] = [];
  const designed: boolean[] = [];
  const joins = circular ? m : m - 1;
  for (let j = 0; j < joins; j++) {
    const a = j;
    const b = (j + 1) % m;
    const found = findOverlap(seqs[a], seqs[b], method.minOverlap);
    if (found) {
      lengths.push(found);
      designed.push(false);
      reused.push({ index: a, left: names[a], right: names[b], bases: seqs[a].slice(-found), merged: null, kept: null });
      continue;
    }
    const L = method.overlap;
    const ampA = !!inputs[a].pcr;
    const ampB = !!inputs[b].pcr;
    designed.push(true);
    // The overlap is cut from the neighbours' ends, so a piece shorter than its share of it
    // can only give what it has. Record what the tails really carry, never what was asked
    // for: joining on more bases than the pieces share eats sequence off the product.
    let added: number | null = null;
    if (ampA && ampB && method.split && a !== b) {
      const half = Math.floor(L / 2);
      tails[b].forward = seqs[a].slice(-half);
      tails[a].reverse = reverseComplement(seqs[b].slice(0, L - half));
      added = tails[b].forward.length + tails[a].reverse.length;
    } else if (ampB && !(ampA && b === 0)) {
      tails[b].forward = seqs[a].slice(-L);
      added = tails[b].forward.length;
    } else if (ampA) {
      tails[a].reverse = reverseComplement(seqs[b].slice(0, L));
      added = tails[a].reverse.length;
    } else problems.push(`${names[a]} and ${names[b]} share no overlap of ${method.minOverlap}–${OVERLAP_SEARCH_MAX} bases at their join (longer ones aren't searched for). Amplify one of them by PCR to add the overlap.`);
    // Nothing to join on is not a short overlap, it is not an assembly: a piece with no
    // sequence in it leaves the two neighbours sharing nothing, and keeping every base of
    // nothing is not a product. Say so and build none.
    if (added === 0) {
      problems.push(`There are no bases to join ${names[a]} and ${names[b]} on. Check that both pieces have sequence in them.`);
      lengths.push(null);
    } else {
      lengths.push(added);
      if (added !== null && added < L) {
        const short = added < method.minOverlap ? `, shorter than the ${baseCount(method.minOverlap)} this method needs` : "";
        problems.push(`${names[a]} and ${names[b]} are too short to carry the whole ${L} base overlap, so it can only be ${baseCount(added)}${short}. Lengthen the shorter piece, or join it some other way.`);
      }
    }
  }

  const pieces: AssemblyPlan["pieces"] = [];
  inputs.forEach((input, i) => {
    if (!input.pcr) {
      pieces.push({ name: names[i], fragment: prepared[i], primers: [] });
      return;
    }
    const { template, range } = input.pcr;
    const length = rangeLength(range, template.sequence.length);
    const pair = designPair(template.sequence, template.circular, range.start, range.end, {
      ...design, maxLength: Math.min(design.maxLength, length), moveEnds: 0,
      forwardTail: tails[i].forward, reverseTail: tails[i].reverse, trimTails: false
    });
    if (!pair) {
      problems.push(`No primers could be designed for ${names[i]}.`);
      pieces.push({ name: names[i], fragment: prepared[i], primers: [] });
      return;
    }
    const f = tails[i].forward.toUpperCase();
    const r = tails[i].reverse.toUpperCase();
    const forward = { ...pair.forward, name: `${names[i]}-F` };
    const reverse = { ...pair.reverse, name: `${names[i]}-R` };
    const product = pcrProduct(template.sequence, template.circular, forward, reverse);
    if (!product || product.sequence.toUpperCase() !== f + seqs[i] + reverseComplement(r)) {
      problems.push(`The primers for ${names[i]} don't amplify the selected fragment with its overlaps.`);
      pieces.push({ name: names[i], fragment: prepared[i], primers: [] });
      return;
    }
    const data = productDocument(template, product);
    pieces.push({
      name: names[i],
      fragment: { ...prepared[i], data, left: BLUNT, right: BLUNT },
      primers: [
        { name: `${names[i]}-F`, bases: pair.forward.bases, tail: f.length, tm: pair.forward.tm, strand: 1 },
        { name: `${names[i]}-R`, bases: pair.reverse.bases, tail: r.length, tm: pair.reverse.tm, strand: -1 }
      ]
    });
  });

  const joinInfo: AssemblyJoin[] = lengths.map((L, j) => {
    if (L === null) return { bases: "", tm: null, designed: designed[j] };
    const next = (j + 1) % m;
    const bases = designed[j]
      ? (tails[next].forward + seqs[next] + reverseComplement(tails[next].reverse)).slice(0, L).toUpperCase()
      : seqs[next].slice(0, L);
    return { bases, tm: overlapTm(bases, method), designed: designed[j] };
  });
  const tmName = TM_METHODS.find(x => x.id === method.tmMethod)?.short ?? method.tmMethod;
  let unknownOverlap = false;
  joinInfo.forEach((x, j) => {
    const other = names[(j + 1) % m];
    if (!x.bases) return;
    // Whether an overlap can be assessed at all is a separate question from whether it
    // meets a minimum, and it is asked of every method: In-Fusion sets no minimum, which
    // must not switch off the check that the sequence is known. There are two reasons a
    // melting temperature can't be had, and saying the wrong one is worse than saying
    // neither, so they are told apart here rather than reported as one.
    if (x.tm === null) {
      if (/[^ACGT]/.test(x.bases)) {
        unknownOverlap = true;
        problems.push(`The overlap between ${names[j]} and ${other} has bases that aren't A, C, G or T, so there is no telling whether it will anneal. An overlap needs known sequence.`);
      }
      else problems.push(`The overlap between ${names[j]} and ${other} is ${baseCount(x.bases.length)}, too short to work out a melting temperature for.`);
      return;
    }
    if (method.minTm && x.tm < method.minTm) problems.push(`The overlap between ${names[j]} and ${other} melts at ${x.tm.toFixed(1)} °C (${tmName}); ${method.minTm} °C or more joins more reliably.`);
  });

  const failed = () => ({ pieces, joins: joinInfo, product: null, layout: null, problems, notes: [...notes, ...reusedNotes(reused)], reused });
  if (unknownOverlap || lengths.some(L => L === null) || pieces.some((p, i) => inputs[i].pcr && !p.primers.length)) {
    // No product, so no lengths to quote, but a reused overlap is still worth saying.
    return failed();
  }
  const built = joinFragments(
    pieces.map(p => p.fragment),
    lengths as number[],
    circular
  );
  if (!built) {
    problems.push("The pieces and their overlaps don't form a valid product. Check for empty pieces or overlaps that share the same bases.");
    return failed();
  }
  const { data, layout } = built;
  // Whether a join's overlap reads the same anywhere else in the product it builds. This
  // looks for repeated sequence, which is what makes a second pairing possible; it does not
  // work out which ends are free to react, so it reports competition as possible, not
  // certain. See the scope note on this check in docs/cloning-plan.md.
  joinInfo.forEach((x, j) => {
    if (!x.bases) return;
    const found = overlapMatches(data.sequence, circular, x.bases);
    const other = names[(j + 1) % m];
    // By construction the overlap is in the product it was cut from. If it is not, the plan
    // contradicts itself and must not be described as checked.
    if (!found.length) {
      problems.push(`The ${baseCount(x.bases.length)} joining ${names[j]} and ${other} ${x.bases.length === 1 ? "isn't" : "aren't"} in the product this plan builds, so the plan doesn't hold together and shouldn't be relied on.`);
      return;
    }
    if (found.length < 2) return;
    // A short or repetitive overlap can read the same in hundreds of places, and a message
    // that lists them all is a message nobody reads. Name the first few and the total.
    const shown = found.slice(0, 6).map(f => `${(f.start + 1).toLocaleString("en-GB")}${f.direct ? "" : " on the other strand"}`);
    const where = found.length > shown.length ? `${shown.join(", ")} and ${(found.length - shown.length).toLocaleString("en-GB")} more` : shown.join(", ");
    const reads = x.bases.length === 1 ? "reads" : "read";
    problems.push(`The ${baseCount(x.bases.length)} joining ${names[j]} and ${other} ${reads} the same in ${found.length.toLocaleString("en-GB")} places in the product, at ${where}, so more than one of them could pair with the join. An overlap is most dependable as the only match: move the join into sequence that isn't repeated.`);
  });
  // The designed primers, where they bind in full on the product.
  const primers = pieces.flatMap(p => p.primers).flatMap(p => {
    const site = findBindingSites(p.bases, data.sequence, circular).find(s => !s.possible && s.strand === p.strand && s.length === p.bases.length && !s.mismatches && !s.insertions && !s.deletions);
    return site ? [{ id: newId("p"), name: p.name, start: site.start, end: site.end, strand: p.strand, bases: p.bases.toUpperCase(), notes: {}, raw: {} }] : [];
  });
  for (const r of reused) {
    r.merged = data.sequence.length;
    r.kept = data.sequence.length + r.bases.length;
  }
  notes.push(...reusedNotes(reused));
  return { pieces, joins: joinInfo, product: { ...data, primers: [...data.primers, ...primers] }, layout, problems, notes, reused };
}

/** "1 base", "20 bases": lengths appear in several messages and one of them read "1 bases". */
const baseCount = (n: number) => `${n.toLocaleString("en-GB")} base${n === 1 ? "" : "s"}`;

/** Where a stretch of bases reads the same again, and on which strand. */
export interface OverlapMatch {
  /** 0-based start on the sequence; on a circle a match may run on past the end. */
  start: number;
  /** True when it reads the same way round, false when it is the reverse complement. */
  direct: boolean;
}

/**
 * Every place in a sequence that a stretch of bases could pair with, on either strand: a
 * join can land on any of them. Matches are found a base at a time, because copies of a
 * tandem repeat overlap each other and that is the case this exists for. A circular
 * sequence runs on past its end, so the seam is searched too. Case is ignored, since a
 * file's own capitalisation is kept in `SeqData` and says nothing about the bases. A
 * stretch that is its own reverse complement is reported once per place, not twice.
 */
export function overlapMatches(sequence: string, circular: boolean, bases: string): OverlapMatch[] {
  const needle = bases.toUpperCase();
  if (!needle) return [];
  const upper = sequence.toUpperCase();
  const hay = circular && upper.length >= needle.length ? upper + upper.slice(0, needle.length - 1) : upper;
  const out: OverlapMatch[] = [];
  const find = (what: string, direct: boolean) => {
    for (let i = hay.indexOf(what); i >= 0; i = hay.indexOf(what, i + 1)) out.push({ start: i, direct });
  };
  find(needle, true);
  const rc = reverseComplement(needle);
  if (rc !== needle) find(rc, false);
  return out.sort((x, y) => x.start - y.start);
}

/**
 * Joining on bases the pieces already share keeps one copy of them, and two different
 * molecules fit that sequence. Say which one was built and what the other would be.
 *
 * The other one can't be had by trimming the shared bases off a piece and letting the
 * primers put an overlap back: a designed overlap is made from bases the neighbours
 * already have, so it adds nothing and the product comes out the same length.
 *
 * Nor is it enough to group both copies into one piece. The overlap is what has to be
 * unique, and where it isn't split across the junction (In-Fusion) it is taken whole from
 * one piece's end, so a piece ending in a tandem repeat hands the join an overlap that
 * occurs twice inside it. The copies have to be grouped *and* the join moved past them,
 * into sequence that occurs once. `overlapMatches` reports it when they aren't; this note
 * says the one thing that check can't, which of the two molecules was built.
 */
function reusedNotes(reused: ReusedOverlap[]): string[] {
  return reused.map(r => {
    // merged and kept are null when no product was built, so the note turns hypothetical.
    const joined = r.merged === null
      ? `${r.left} ends with the ${r.bases.length} bases ${r.right} starts with, so they would be joined on them and the product would keep one copy.`
      : `${r.left} already ends with the ${r.bases.length} bases ${r.right} starts with, so they were joined on them and the product keeps one copy (${r.merged} bp).`;
    const each = r.kept === null
      ? "If each piece was meant to keep its own copy, that isn't what this builds:"
      : `If each piece was meant to keep its own copy (${r.kept} bp), this won't build it:`;
    return `${joined} ${each} two copies in a row give the join two places to land. Both copies have to go inside one piece, and the join has to sit past them in sequence that occurs only once; grouping them is not enough on its own, as an overlap taken whole from one piece's end can fall inside the repeat.`;
  });
}

// ---------- Golden Gate ----------

/** Type IIS enzymes in the list that Golden Gate kits use. */
export const GOLDEN_GATE_ENZYMES = ["BsaI", "BsmBI", "BbsI", "SapI"];

export interface GoldenGateResult {
  /** The pieces in the order they join, starting with the first part's. */
  order: Fragment[];
  product: SeqData | null;
  layout: Layout | null;
  problems: string[];
}

/**
 * A one-pot Golden Gate reaction: every part is cut, pieces that keep a site are cut
 * again, and the rest join by their overhangs. The first part (the vector) starts the
 * chain; the overhangs decide the order and orientation of the others.
 */
export function goldenGate(parts: { name: string; data: SeqData; methylation?: DnaMethylation }[], enzyme: string): GoldenGateResult {
  enzyme = enzymeName(enzyme) ?? enzyme;
  const problems: string[] = [];
  const failed = (order: Fragment[] = []): GoldenGateResult => ({ order, product: null, layout: null, problems: [...new Set(problems)] });
  const pool = parts.map(p => {
    const digested = fragmentDigest(p.data, [enzyme], p.methylation);
    if (digested.problem) {
      problems.push(`${p.name}: ${digested.problem}`);
      return [];
    }
    if (!digested.cut) {
      problems.push(`${enzyme} doesn't cut ${p.name}.`);
      return [];
    }
    const kept = digested.fragments.filter(f => f.left.enzyme === enzyme && f.right.enzyme === enzyme && f.left.kind !== "blunt" && f.right.kind !== "blunt" && !digestSites(f.data.sequence, false, [enzyme]).length);
    if (!kept.length) problems.push(`No fragment of ${p.name} has two ${enzyme} ends and no remaining ${enzyme} site.`);
    if (kept.length > 1) problems.push(`${enzyme} cuts inside ${p.name}. More than one fragment from it could join.`);
    return kept.map(f => ({ ...f, source: { ...f.source, name: p.name } }));
  });
  if (pool.length < 2 || pool.some(fs => !fs.length)) return failed();
  if (pool.some(fs => fs.some(f => [f.left, f.right].some(e => /[^ACGT]/.test(e.bases))))) {
    problems.push("An overhang contains unknown bases, so its joins can’t be determined.");
    return failed();
  }
  for (const fs of pool) for (const f of fs) {
    for (const e of [f.left, f.right]) {
      if (e.bases === reverseComplement(e.bases)) problems.push(`${f.source.name}'s overhang ${e.bases} pairs with itself, so pieces can join either way round.`);
    }
  }
  const options = new Map<string, { part: number; fragment: Fragment }[]>();
  pool.slice(1).forEach((fs, i) => {
    for (const f of fs) for (const fragment of [f, flip(f)]) {
      const key = endKey(fragment.left);
      const choices = options.get(key) ?? [];
      choices.push({ part: i + 1, fragment });
      options.set(key, choices);
    }
  });
  let solution: { order: Fragment[]; data: SeqData; layout: Layout } | undefined;
  let multiple = false;
  let recut = false;
  // The parts left out of a circle the search found without them (the one leaving out fewest): a witness that such a circle forms, not a list of them.
  let witness = null as string[] | null;
  let longest: Fragment[] = [];
  // Repeated overhangs can make the number of paths grow exponentially.
  const limit = 10_000;
  let checked = 0;
  const used = new Set<number>([0]);
  const search = (order: Fragment[]) => {
    if (++checked > limit || multiple) return;
    if (order.length > longest.length) longest = [...order];
    const end = order[order.length - 1].right;
    if (compatible(end, order[0].left)) {
      if (used.size < parts.length) {
        const omitted = parts.filter((_, i) => !used.has(i)).map(p => p.name);
        if (!witness || omitted.length < witness.length) witness = omitted;
      } else {
        const joined = joinFragments(order, order.map(f => overhangLength(f.right)), true);
        if (!joined) return;
        if (digestSites(joined.data.sequence, true, [enzyme]).length) recut = true;
        else if (!solution) solution = { order: [...order], ...joined };
        else if (!sameCircularSequence(solution.data.sequence, joined.data.sequence)) multiple = true;
      }
    }
    for (const { part, fragment } of options.get(endKey(end)) ?? []) {
      if (multiple || checked > limit) break;
      if (used.has(part)) continue;
      used.add(part);
      order.push(fragment);
      search(order);
      order.pop();
      used.delete(part);
    }
  };
  for (const backbone of pool[0]) {
    search([backbone]);
    if (multiple || checked > limit) break;
  }
  if (witness) {
    // Only what this search found. Beside a circle with every part (or a search cut short, which may have one) this is
    // an extra one; with neither, every part is required, so there is no product and the report says why.
    const without = nameList(witness);
    problems.push(solution || recut || multiple || checked > limit
      ? `A circle can also form without all the selected parts; the one found leaves out ${without}.`
      : `A circle forms without ${without}, but not with all the selected parts, so no product is offered.`);
  }
  if (recut) problems.push(`An assembly recreates a ${enzyme} site and would be cut again.`);
  if (checked > limit) problems.push("Too many ways to join the parts to identify one product.");
  if (multiple) problems.push("More than one circular assembly uses all the selected parts.");
  if (multiple || checked > limit) return failed();
  if (solution) return { order: solution.order, product: solution.data, layout: solution.layout, problems: [...new Set(problems)] };
  if (!witness && !recut && longest.length) {
    const last = longest[longest.length - 1];
    problems.push(`Nothing joins the ${last.right.bases} end of ${last.source.name} into a complete circle.`);
  }
  return failed(longest);
}

const endKey = (e: FragmentEnd) => `${e.kind}:${e.bases}`;

/** "U", "A and B", "A, B and C". */
const nameList = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

function sameCircularSequence(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const doubled = a.toUpperCase().repeat(2);
  return doubled.includes(b.toUpperCase()) || doubled.includes(reverseComplement(b).toUpperCase());
}
