// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// The Map tab: a circular (or linear) map of the sequence drawn as SVG, with features,
// primers and cut sites, labels laid out so they don't overlap, and selection by clicking
// annotations or dragging around the map.

import { h } from "../ui/dom.ts";
import { enzymeControls, enzymeSummary } from "./enzymeControls.ts";
import { fontStack, s, textWidth } from "../ui/svg.ts";
import { cutSiteById, cutSites, featureStyles, gcValues, orfs, orfTitle, primerColors } from "../doc/analysis.ts";
import type { DocContext } from "../doc/context.ts";
import { type CutSite } from "../lib/enzymes.ts";
import { cutCountText, methylationNote } from "../lib/methylation.ts";
import type { Focus } from "../doc/store.ts";
import { menuTargetAt } from "../doc/contextMenu.ts";
import { isPickClick, pickSite } from "../doc/pickEnzyme.ts";
import { enzymeOf, pickedEnzymes } from "../lib/enzymePick.ts";
import { layoutRegions, regionColor, regionRange, regionSpans, regionsOf, regionTitle, type ProteinRegion } from "../lib/regions.ts";
import { featureGaps, longestFeatureBand, pieces as rangePieces, rangeLength, type Range, type SeqData, type SeqFeature } from "../lib/seqdata.ts";
import { checkIcon, iconSvg } from "../ui/icons.ts";
import { fmt, fmtRange } from "../ui/format.ts";
import { selectedRanges } from "../lib/selection.ts";
import { sweep, sweptRange } from "../lib/mapDrag.ts";
import { gcRuns, joinAtOrigin, overviewWindow, type GcRun } from "../lib/gc.ts";
import { GC_CHIP_LABEL, gcChipTitle, gcRunTitle, gcWindowText } from "./gcStrip.ts";
import { layoutName, LENGTH_SIZE, type NameLines } from "../lib/mapName.ts";
import { groupLinearCutSites, layoutLinearLabels, maxLinearLabelWidth, type LinearLabel, type PlacedLinearLabel } from "../lib/linearMapLabels.ts";
import { openProteinDialog, proteinAt } from "./proteinDialog.ts";
import { openEnzymeDialog } from "./enzymeDialog.ts";
import { openPrimerDialog } from "./primerDialog.ts";
import { imageButtons } from "./imageExport.ts";
import { imageFileName } from "../lib/imageExport.ts";


interface LabelItem {
  angle: number;
  /** Radius where the leader line starts. */
  r: number;
  text: string;
  kind: "feature" | "primer" | "cutsite";
  id: string;
  region?: number;
  /** The feature's or primer's own colour, for its mark, text and leader. */
  color?: string;
  /** Which way a primer points, for its mark. */
  strand?: 1 | -1;
  /** An enzyme that cuts once, which is the one people look for. */
  unique?: boolean;
  /** Tooltip, for labels whose shape on the map has none. */
  title?: string;
  /** The cut site an enzyme's label names, for the mark after a blocked one. */
  site?: CutSite;
  width: number;
  y: number;
  ly: number;
}

interface LinearMapLabel extends Pick<LabelItem, "kind" | "id" | "region" | "color" | "unique" | "site"> {
  text: string;
  title: string;
  textWidth: number;
  /** Offset from the label track to the edge of the mark. */
  from: number;
}

interface LinearCutGroup {
  kind: "cut-group";
  id: string;
  text: string;
  sites: CutSite[];
}

/** A mark across a gap or the origin is named at its widest drawn piece. */
function widestPiece(pieces: Range[]): Range {
  return pieces.reduce((widest, p) => p.end - p.start > widest.end - widest.start ? p : widest);
}

const pieceCentre = (p: Range) => (p.start + p.end + 1) / 2;

/** Leave the mark where its leader can pass the stripes or arrows in front of it. */
function exposedCentre(pieces: Range[], blockers: Range[]): number {
  const middle = pieceCentre(widestPiece(pieces));
  if (!blockers.some(b => b.start <= middle && middle <= b.end + 1)) return middle;
  const ordered = [...blockers].sort((a, b) => a.start - b.start);
  let nearest = middle;
  let distance = Infinity;
  const consider = (start: number, end: number) => {
    if (end < start) return;
    const x = pieceCentre({ start, end });
    if (Math.abs(x - middle) < distance) {
      nearest = x;
      distance = Math.abs(x - middle);
    }
  };
  for (const piece of pieces) {
    let start = piece.start;
    for (const b of ordered) {
      if (b.end < start) continue;
      if (b.start > piece.end) break;
      consider(start, b.start - 1);
      start = b.end + 1;
    }
    consider(start, piece.end);
  }
  return nearest;
}

/** Width of the mark before a primer's label, and the space after it, for labels of `px`. */
const glyphSize = (px: number) => px * 0.85;
const glyphGap = (px: number) => Math.max(3, px * 0.35);
/** Room either side of a feature's name inside its background. */
const chipPad = (px: number) => Math.max(3, px * 0.45);
/** Enzymes are set smaller, in monospace (`.sv-map-label-cut`), so they read as the quiet kind. */
const CUT_SCALE = 0.92;

/**
 * The background behind a feature's name, a tint of the feature's colour: features are what
 * a map is read for, so they get the strongest mark. It starts at `x` and grows towards
 * `dir` over `textW` and its padding, centred on `y`.
 */
function labelChip(l: Pick<LabelItem, "id" | "color">, x: number, y: number, textW: number, px: number, dir: 1 | -1): SVGElement {
  const w = textW + 2 * chipPad(px);
  const hgt = px * 1.12;
  return s("rect", {
    x: f1(dir > 0 ? x : x - w),
    y: f1(y - hgt / 2),
    width: f1(w),
    height: f1(hgt),
    rx: f1(px * 0.3),
    class: "sv-map-chip",
    style: l.color ? `--lc:${l.color}` : undefined,
    "data-kind": "feature",
    "data-id": l.id
  });
}

/**
 * The small mark beside a primer's or a region's label: an arrow pointing the primer's way,
 * or a square of the region's colour, which tells which of a protein's many small segments
 * a name belongs to. It is `size` wide from `x`, growing towards `dir`, centred on `y`.
 * Features have a background instead (`labelChip`), and enzymes nothing: with dozens of
 * them marks made the map busy, and their font and dotted leader set them apart already.
 */
function labelGlyph(l: Pick<LabelItem, "kind" | "id" | "color" | "strand" | "region">, x: number, y: number, size: number, dir: 1 | -1): SVGElement | null {
  const x0 = dir > 0 ? x : x - size;
  const at = { "data-kind": l.kind, "data-id": l.id };
  if (l.region !== undefined) {
    const side = size * 0.64;
    return s("rect", { ...at, "data-region": l.region, x: f1(dir > 0 ? x0 : x0 + size - side), y: f1(y - side / 2), width: f1(side), height: f1(side), rx: f1(side * 0.22), fill: l.color, class: "sv-map-swatch" });
  }
  if (l.kind === "primer") {
    const reverse = l.strand === -1;
    const tip = reverse ? x0 : x0 + size;
    const back = reverse ? size * 0.4 : -size * 0.4;
    const hh = size * 0.34;
    const d = `M${f1(reverse ? x0 + size : x0)},${f1(y)} H${f1(tip)} M${f1(tip + back)},${f1(y - hh)} L${f1(tip)},${f1(y)} L${f1(tip + back)},${f1(y + hh)}`;
    return s("path", { ...at, d, class: "sv-map-glyph sv-map-glyph-primer", style: l.color ? `--pc:${l.color}` : undefined });
  }
  return null;
}

/**
 * An enzyme's tooltip: how often it cuts, which is what decides whether it is any use, and
 * what Dam or Dcm methylation does to this site.
 */
const cutTitle = (c: CutSite) => {
  const count = c.sites === c.cuts && c.cuts === 1 ? `cuts once, at ${fmt(c.cut)}` : `${cutCountText(c.sites, c.cuts)} · this site at ${fmt(c.cut)}`;
  return `${c.enzyme} · ${count}${c.methylation ? `\n${methylationNote(c.methylation, c.enzyme)}` : ""}`;
};

/**
 * A site methylation blocks keeps its place on the map, with a small "m" after its name in
 * the name's own grey (`.sv-map-methyl`) and its tick dashed. It is measured as part of the
 * name, so leaders never run into the next one.
 */
const METHYL_MARK = "m";
const METHYL_SCALE = 0.72;
const cutLabelWidth = (c: CutSite, font: string, markFont: string) => textWidth(c.enzyme, font) + (c.methylation?.blocked ? textWidth(METHYL_MARK, markFont) + 1 : 0);
const methylMark = (c: CutSite, px: number) =>
  c.methylation?.blocked ? s("tspan", { class: "sv-map-methyl", dx: "1", dy: f1(-px * 0.38), "font-size": f1(px * METHYL_SCALE) }, METHYL_MARK) : null;

/** Map tooltips name the owning CDS, including for a region nested in another region. */
const mapRegionTitle = (r: ProteinRegion, f: SeqFeature) => `${regionTitle(r)} · region of ${f.name}`;

/** Class names of a label's text, by kind (and, for an enzyme, whether it cuts once). */
const labelClass = (l: Pick<LabelItem, "kind" | "unique" | "region">) =>
  l.kind === "cutsite" ? `sv-map-label sv-map-label-cut${l.unique ? " sv-map-unique" : ""}` : l.kind === "primer" ? "sv-map-label sv-map-label-primer" : l.region !== undefined ? "sv-map-label sv-map-region-label" : "sv-map-label sv-map-label-feature";

interface Geometry {
  n: number;
  rotation: number;
  circular: boolean;
  /** Linear map: x of position 0 and px per base. */
  x0?: number;
  scale?: number;
  selTop?: number;
  selBottom?: number;
  /** Circular map: the radii of what is drawn on the circle, from the ruler to the cut-site ticks. */
  ring?: { inner: number; outer: number };
}

/**
 * What drawing the map leaves for the view to work with: its shapes by what they stand
 * for, the layer the selection is drawn in, its geometry and the name in the middle. A
 * drawing for an image (`MapView.figure`) is drawn the same way and its record dropped.
 */
interface Drawing {
  shapes: Map<string, Element[]>;
  sel: SVGGElement | null;
  geom: Geometry | null;
  nameEl: SVGTextElement | null;
  /**
   * The linear map's counts of crowded cut sites: buttons over the drawing, so they can be
   * pressed and reached by Tab. An image draws them in its SVG instead.
   */
  cutGroups: Map<string, HTMLButtonElement>;
  /** Drawn for an image, whose background may be transparent and which nothing presses. */
  image: boolean;
}

const newDrawing = (image = false): Drawing => ({ shapes: new Map(), sel: null, geom: null, nameEl: null, cutGroups: new Map(), image });

function addShape(out: Drawing, key: string, el: Element) {
  const list = out.shapes.get(key);
  if (list) list.push(el);
  else out.shapes.set(key, [el]);
}

/** The width of the linear map as an image: the whole sequence, whatever the view's zoom. */
const LINEAR_IMAGE_WIDTH = 1200;

/** Kept for the visit, so the next image of a map is made the same way. */
const mapImage = { transparent: false };

/**
 * How far from the drawn sequence, in screen pixels, a press on empty space still places the
 * cursor or starts a selection, so a click needn't land exactly on the circle.
 */
const NEAR_PX = 12;
/** Two presses on the sequence's name within this many milliseconds rename it. */
const DOUBLE_MS = 500;

const BAND_OUT = 151;
const BAND = 18;
const LANE_STEP = 22;
const PRIMER_R = 158;
/**
 * A protein's regions are stripes in their colours along its CDS's outer edge (the bottom
 * edge on the linear map), inside the band, where no tick, primer or leader is drawn. The
 * first lane is at the edge; each further lane (nesting, overlaps) is a thinner stripe in
 * from it. Neighbouring regions are a hair apart.
 */
const STRIPE = 4;
const STRIPE_INNER = 2;
const STRIPE_GAP = 0.5;
const STRIPE_HAIR = 0.45;
/** How far in from the CDS's edge a lane's stripe starts and ends. */
function stripeDepth(lane: number): [number, number] {
  const from = lane ? STRIPE + STRIPE_GAP + (lane - 1) * (STRIPE_INNER + STRIPE_GAP) : 0;
  return [from, from + (lane ? STRIPE_INNER : STRIPE)];
}
/** How much of its band a protein's stripes take; its name sits in the rest. */
const stripeRoom = (lanes: number) => (lanes ? stripeDepth(lanes - 1)[1] : 0);
/** Whether a name `px` high fits across a band beside its stripes (a stripe's edge needs less margin). */
const fitsAcross = (px: number, band: number, room: number) => px <= band - (room ? room + 1 : 3);

/** A region's stripe, cut to its CDS's shape, under a wider clear stroke that is easier to point at. */
function stripeShape(d: string, clip: string, f: SeqFeature, index: number, color: string, title: string): SVGGElement {
  return s("g", { class: "sv-map-region", "data-kind": "feature", "data-id": f.id, "data-region": index }, s("title", null, title), s("path", { d, fill: color, "clip-path": `url(#${clip})`, class: "sv-map-stripe" }), s("path", { d, class: "sv-map-stripe-hit" }));
}
const PRIMER_STEP = 7;
/** ORF arcs inside the features: thickness and lane step. */
const ORF_BAND = 4;
const ORF_STEP = 7;
/**
 * GC content: a ring inside the features and ORFs, outside the ruler (on the linear map, a
 * band between the ruler and the features), in the Sequence tab's colours and over the
 * window of its overview strip (docs/gc-content-plan.md). Its width, and the room either side.
 */
const GC_RING = 6;
const GC_GAP = 3;

/** The runs of GC levels along the whole sequence, at the overview's scale; around a circle, one across the origin is one run. */
function gcRunsAlong(d: SeqData, around: boolean): GcRun[] {
  const n = d.sequence.length;
  const values = gcValues(d, overviewWindow(n));
  const runs = gcRuns(n, i => values[i]);
  return around ? joinAtOrigin(runs, n) : runs;
}

/** A run of the GC ring or band, drawn as a thick stroke along `d` (or a whole circle) and named in its tooltip. */
function gcShape(tag: "path" | "circle" | "line", attrs: Record<string, string | number>, run: GcRun): SVGElement {
  return s(tag, { ...attrs, class: `sv-map-gc-${run.level}` }, s("title", null, gcRunTitle(run)));
}

/** A "nice" ruler step giving roughly `count` ticks over `n`. */
function niceStep(n: number, count: number): number {
  const raw = n / count;
  const pow = 10 ** Math.floor(Math.log10(Math.max(1, raw)));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

const isMac = /Mac/.test(navigator.platform || navigator.userAgent);

// The zoom slider runs 0…100 on a log scale up to 8×, so each step enlarges by about 2%.
const ZOOM_MAX = 8;
const zoomToSlider = (z: number) => Math.round((Math.log(Math.max(1, z)) / Math.log(ZOOM_MAX)) * 100);
const sliderToZoom = (v: number) => Math.round(ZOOM_MAX ** (v / 100) * 100) / 100;

const f1 = (v: number) => (Math.round(v * 10) / 10).toString();

function pt(a: number, r: number): [number, number] {
  const t = (a * Math.PI) / 180;
  return [r * Math.sin(t), -r * Math.cos(t)];
}
const P = (p: [number, number]) => `${f1(p[0])},${f1(p[1])}`;

/** What a clicked shape stands for; a region's band also says which region. */
function hitOf(el: Element): Focus {
  const region = el.getAttribute("data-region");
  return { kind: el.getAttribute("data-kind") as Focus["kind"], id: el.getAttribute("data-id") || "", ...(region === null ? {} : { region: Number(region) }) };
}

/** Degrees an arrowhead takes on an arc of `span` degrees at radius `rm`. */
const headAngle = (span: number, rm: number, dir: number, headPx = 9) => (dir ? Math.min((headPx / (2 * Math.PI * rm)) * 360, span * 0.6) : 0);

/**
 * Annular segment from angle a0 to a1 (clockwise, degrees), with an optional arrowhead.
 * `notch` cuts a notch of that many degrees into the start or end, for a neighbour's
 * arrowhead to sit in, so features that touch meet without a gap.
 */
function arcShape(a0: number, a1: number, r1: number, r2: number, dir: 1 | -1 | 0, headPx = 9, notch: [number, number] = [0, 0]): string {
  let span = a1 - a0;
  if (span <= 0) span += 360;
  span = Math.min(span, 359.6);
  const b = a0 + span;
  const rm = (r1 + r2) / 2;
  const hb = headAngle(span, rm, dir, headPx);
  const s0 = dir === -1 ? a0 + hb : a0 - notch[0];
  const s1 = dir === 1 ? b - hb : b + notch[1];
  const large = s1 - s0 > 180 ? 1 : 0;
  let d = `M${P(pt(s0, r2))} A${r2},${r2} 0 ${large} 1 ${P(pt(s1, r2))} `;
  if (dir === 1 || notch[1]) d += `L${P(pt(b, rm))} `;
  d += `L${P(pt(s1, r1))} A${r1},${r1} 0 ${large} 0 ${P(pt(s0, r1))} `;
  if (dir === -1 || notch[0]) d += `L${P(pt(a0, rm))} `;
  return d + "Z";
}

/** A bar from x1 to x2 with an arrowhead or a notch (for a neighbour's arrowhead) at either end. */
function barPath(x1: number, x2: number, y: number, hgt: number, head: { left: number; right: number }, notch: { left: number; right: number }): string {
  const mid = f1(y + hgt / 2);
  const lx = head.left ? x1 + head.left : x1 - notch.left;
  const rx = head.right ? x2 - head.right : x2 + notch.right;
  const right = head.right || notch.right ? `L${f1(x2)},${mid} ` : "";
  const left = head.left || notch.left ? `L${f1(x1)},${mid} ` : "";
  return `M${f1(lx)},${y} H${f1(rx)} ${right}L${f1(rx)},${y + hgt} H${f1(lx)} ${left}Z`;
}

/**
 * For each feature, the feature in the same lane that ends where it starts with an arrowhead
 * pointing into it (`before`), and the one that starts where it ends pointing back (`after`).
 */
function arrowNeighbours<K>(feats: SeqFeature[], laneOf: (f: SeqFeature) => K, n: number): Map<SeqFeature, { before?: SeqFeature; after?: SeqFeature }> {
  const out = new Map<SeqFeature, { before?: SeqFeature; after?: SeqFeature }>();
  const byStart = new Map<string, SeqFeature[]>();
  for (const f of feats) {
    const k = `${laneOf(f)}:${f.start}`;
    byStart.set(k, [...(byStart.get(k) ?? []), f]);
  }
  for (const g of feats) {
    for (const f of byStart.get(`${laneOf(g)}:${(g.end + 1) % n}`) ?? []) {
      if (f === g) continue;
      // Only one of two arrowheads pointing at each other can sit in a notch: neither does.
      if (g.strand === 1 && f.strand !== -1) out.set(f, { ...out.get(f), before: g });
      if (f.strand === -1 && g.strand !== 1) out.set(g, { ...out.get(g), after: f });
    }
  }
  return out;
}

/** Labels beside the map are cut short so one long name can't shrink the whole map. */
const shortLabel = (name: string, max = 32) => (name.length > max ? `${name.slice(0, max - 1).trimEnd()}…` : name);

function arcPath(a0: number, a1: number, r: number, reverse: boolean): string {
  let span = a1 - a0;
  if (span <= 0) span += 360;
  const b = a0 + Math.min(span, 359.6);
  const large = b - a0 > 180 ? 1 : 0;
  return reverse ? `M${P(pt(b, r))} A${r},${r} 0 ${large} 0 ${P(pt(a0, r))}` : `M${P(pt(a0, r))} A${r},${r} 0 ${large} 1 ${P(pt(b, r))}`;
}

/** Places labels on one side without overlaps, keeping each close to where it points. */
function layoutLabels(items: LabelItem[], gap: number) {
  items.sort((a, b) => a.y - b.y);
  let clusters: LabelItem[][] = items.map(it => [it]);
  const place = (c: LabelItem[]) => {
    const mean = c.reduce((s, it) => s + it.y, 0) / c.length;
    const top = mean - ((c.length - 1) * gap) / 2;
    c.forEach((it, k) => (it.ly = top + k * gap));
  };
  clusters.forEach(place);
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < clusters.length - 1; i++) {
      const a = clusters[i];
      const b = clusters[i + 1];
      if (a[a.length - 1].ly + gap > b[0].ly) {
        clusters = [...clusters.slice(0, i), [...a, ...b], ...clusters.slice(i + 2)];
        place(clusters[i]);
        changed = true;
        break;
      }
    }
  }
}

/** Assigns overlapping arcs to lanes (0 = outermost). Intervals are boundary pairs, may wrap. */
function assignLanes<T>(items: { item: T; start: number; end: number }[], n: number, pad: number): Map<T, number> {
  const lanes: [number, number][][] = [];
  const out = new Map<T, number>();
  const piecesOf = (s0: number, e0: number): [number, number][] => (e0 > s0 ? [[s0, e0]] : [[s0, n], [0, e0]]);
  const sorted = [...items].sort((a, b) => ((b.end - b.start + n) % n || n) - ((a.end - a.start + n) % n || n));
  for (const it of sorted) {
    const ps = piecesOf(it.start, it.end);
    let lane = 0;
    for (; lane < lanes.length; lane++) {
      if (!lanes[lane].some(([a, b]) => ps.some(([c, d]) => c < b + pad && a < d + pad))) break;
    }
    if (!lanes[lane]) lanes[lane] = [];
    lanes[lane].push(...ps);
    out.set(it.item, lane);
  }
  return out;
}

export class MapView {
  readonly el: HTMLElement;
  private area: HTMLElement;
  private svgHost: HTMLElement;
  private svg: SVGSVGElement | null = null;
  private selLayer: SVGGElement | null = null;
  private geom: Geometry | null = null;
  private shapes = new Map<string, Element[]>();
  private focused: Element[] = [];
  private hoveredKey: string | null = null;
  private hovered: Element[] = [];
  private hoveredParents: Element[] = [];
  private chips: Record<string, HTMLButtonElement> = {};
  private modeButtons: { circular: HTMLButtonElement; linear: HTMLButtonElement };
  private sliders: { rotate: HTMLInputElement; zoom: HTMLInputElement; label: HTMLInputElement };
  private rotateWrap: HTMLElement;
  private enzymeControls: ReturnType<typeof enzymeControls>;
  private proteinSelect: HTMLSelectElement;
  /** The buttons beside the Cut sites and Regions chips that open their menus. */
  private menuButtons: { cutsites: HTMLButtonElement; regions: HTMLButtonElement };
  /** Export image, which copies or saves the whole map. */
  private imageButton: HTMLButtonElement;
  private closeMenu: (() => void) | null = null;
  /** The sequence's name in the middle of a circular map, which a double-click renames. */
  private nameEl: SVGTextElement | null = null;
  /** The name's last layout, as working it out measures it many times. */
  private nameFit: { key: string; lines: NameLines } | null = null;
  /** The field typed into while renaming, over the name it hides. */
  private renaming: { input: HTMLInputElement; nameEl: SVGTextElement } | null = null;
  private visible = false;
  private stale = true;
  private ctx: DocContext;

  constructor(ctx: DocContext) {
    this.ctx = ctx;
    const chip = (key: "features" | "mapRegions" | "primers" | "orfs" | "mapGc" | "cutsites" | "ruler", label: string) => {
      const b = h("button", { type: "button", class: "sv-chip", onclick: () => ctx.setOptions({ [key]: !ctx.options[key] }) }, checkIcon(), label);
      this.chips[key] = b;
      return b;
    };
    this.modeButtons = {
      circular: h("button", { type: "button", onclick: () => ctx.setOptions({ linearMap: false }) }, "Circular"),
      linear: h("button", { type: "button", onclick: () => ctx.setOptions({ linearMap: true }) }, "Linear")
    };
    this.enzymeControls = enzymeControls(ctx, true);
    this.proteinSelect = h("select", { class: "sv-input sv-input-small", "aria-label": "Protein region detail", onchange: () => ctx.setOptions({ proteinDetail: this.proteinSelect.value as "domains" | "all" }) },
      h("option", { value: "domains" }, "Top level"), h("option", { value: "all" }, "All regions")) as HTMLSelectElement;
    // What a chip draws is chosen in a menu beside it, which says the choice while closed.
    const cutsMenu = this.chipMenu("Cut site options", h("div", { class: "sv-chip-menu-body" }, this.enzymeControls.el, this.enzymeControls.edit));
    const regionsMenu = this.chipMenu("Region options", h("label", { class: "sv-enzyme-filter" }, h("span", null, "Show"), this.proteinSelect));
    this.menuButtons = { cutsites: cutsMenu.button, regions: regionsMenu.button };
    const imageBody = this.imageMenuBody();
    const imageMenu = this.chipMenu("Export image", imageBody.body, imageBody.sync);
    imageMenu.menu.classList.add("sv-chip-menu-end");
    imageMenu.button.replaceChildren(iconSvg("download", 14), "Export image", iconSvg("chevronDown", 12));
    this.imageButton = imageMenu.button;
    const header = h(
      "div",
      { class: "sv-pane-head" },
      chip("features", "Features"),
      h("div", { class: "sv-chip-group" }, chip("mapRegions", "Regions"), regionsMenu.button, regionsMenu.menu),
      chip("primers", "Primers"),
      chip("orfs", "ORFs"),
      chip("mapGc", GC_CHIP_LABEL),
      h("div", { class: "sv-chip-group sv-chip-joined" }, chip("cutsites", "Cut sites"), cutsMenu.button, cutsMenu.menu),
      chip("ruler", "Ruler"),
      // One group at the row's right end, so they wrap together and Export image's menu opens inside the pane.
      h(
        "div",
        { class: "sv-map-head-end sv-push" },
        h("div", { class: "sv-segmented" }, this.modeButtons.circular, this.modeButtons.linear),
        h("div", { class: "sv-chip-group" }, imageMenu.button, imageMenu.menu)
      )
    );
    this.svgHost = h("div", { class: "sv-map-svg" });
    this.area = h("div", { class: "sv-map-area" }, this.svgHost);

    const slider = (label: string, iconName: "rotate" | "zoom" | "text", min: number, max: number, value: number, onInput: (v: number) => void) => {
      const input = h("input", { type: "range", min: String(min), max: String(max), value: String(value), "aria-label": label }) as HTMLInputElement;
      input.addEventListener("input", () => onInput(Number(input.value)));
      return { input, wrap: h("label", { class: "sv-map-slider", title: label }, iconSvg(iconName), input) };
    };
    const rot = slider("Rotate", "rotate", 0, 359, ctx.options.mapRotation, v => ctx.setOptions({ mapRotation: v }));
    const zoom = slider("Zoom", "zoom", 0, 100, zoomToSlider(ctx.options.mapZoom), v => this.zoomTo(sliderToZoom(v)));
    const lab = slider("Label size", "text", 3, 16, ctx.options.labelSize, v => ctx.setOptions({ labelSize: v }));
    this.sliders = { rotate: rot.input, zoom: zoom.input, label: lab.input };
    this.rotateWrap = rot.wrap;
    // Back to the whole map, which every map opens at.
    const fit = h("button", { type: "button", class: "sv-link sv-map-fit", title: "Fit the map to the window", onclick: () => {
      this.ctx.setOptions({ mapZoom: 1 });
      this.area.scrollTo(0, 0);
    } }, "Fit");
    // Only what moves the drawing; what it draws is chosen in the chips above.
    const controls = h("div", { class: "sv-map-controls" }, rot.wrap, h("div", { class: "sv-map-zoom" }, zoom.wrap, fit), lab.wrap);
    this.el = h("div", { class: "sv-map" }, header, this.area, controls);

    this.installPointer();
    ctx.store.subscribe(c => {
      if (c.data) this.invalidate();
      else if (c.selection) this.renderSelection();
    });
    ctx.onOptions(() => this.invalidate());
    new ResizeObserver(() => {
      if (this.isLinear()) this.invalidate();
    }).observe(this.area);
  }

  setVisible(v: boolean) {
    this.visible = v;
    if (!v) {
      this.finishRename(true);
      this.closeMenu?.();
      this.hoverRegion(null);
    }
    if (v && this.stale) this.render();
  }

  /**
   * A button opening `body` under it; one menu is open at a time, and it closes on Escape or a click outside.
   * `onOpen` runs as the menu opens, for a menu whose controls show something other tabs can change.
   */
  private chipMenu(label: string, body: HTMLElement, onOpen?: () => void) {
    const menu = h("div", { class: "sv-chip-menu", role: "dialog", "aria-label": label, hidden: true }, body);
    const button = h("button", { type: "button", class: "sv-chip sv-chip-more", "aria-label": label, "aria-haspopup": "dialog", "aria-expanded": "false" }) as HTMLButtonElement;
    const outside = (e: PointerEvent) => {
      if (!menu.contains(e.target as Node) && !button.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
      button.focus();
    };
    const close = () => {
      menu.hidden = true;
      button.setAttribute("aria-expanded", "false");
      document.removeEventListener("pointerdown", outside, true);
      menu.removeEventListener("keydown", key);
      if (this.closeMenu === close) this.closeMenu = null;
    };
    button.addEventListener("click", () => {
      if (!menu.hidden) return close();
      this.closeMenu?.();
      onOpen?.();
      menu.hidden = false;
      button.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", outside, true);
      menu.addEventListener("keydown", key);
      this.closeMenu = close;
      // The keyboard goes into the menu, so Escape closes it: onto the chosen radio or the select, or
      // in a menu with neither (Export image), its first control.
      (menu.querySelector<HTMLElement>("[role=\"radio\"][aria-checked=\"true\"], select") ?? menu.querySelector<HTMLElement>("input, button"))?.focus();
    });
    return { button, menu };
  }

  /**
   * Under Export image: whether the background is transparent, then Copy image and the saves.
   * The choice is shared by every open file, so `sync` shows it again whenever the menu opens.
   */
  private imageMenuBody(): { body: HTMLElement; sync: () => void } {
    const transparent = h("input", { type: "checkbox", checked: mapImage.transparent, onchange: (e: Event) => { mapImage.transparent = (e.target as HTMLInputElement).checked; } });
    const buttons = imageButtons({
      what: "the map",
      fileName: () => imageFileName(this.ctx.store.data.name, "map"),
      title: () => `${this.isLinear() ? "Linear" : "Circular"} map of ${this.ctx.store.data.name}`,
      figure: () => this.figure(),
      transparent: () => mapImage.transparent
    });
    // Each closes the menu once it has done its part, giving the keyboard back to the button.
    for (const b of buttons)
      b.addEventListener("click", () => {
        this.closeMenu?.();
        this.imageButton.focus();
      });
    return {
      body: h("div", { class: "sv-chip-menu-body sv-map-image" }, h("label", { class: "sv-check-row" }, transparent, "Transparent background"), ...buttons),
      sync: () => { transparent.checked = mapImage.transparent; }
    };
  }

  /**
   * The whole map as an image: fitted to what it draws whatever the zoom or scroll, at the
   * file's rotation and the label size, with what the chips draw and nothing selected or
   * hovered. The linear map gets a width of its own rather than the window's.
   */
  figure(): SVGSVGElement {
    const d = this.ctx.store.data;
    if (!d.sequence.length) throw new Error("This sequence is empty.");
    const out = newDrawing(true);
    return this.isLinear() ? this.buildLinear(d, out, LINEAR_IMAGE_WIDTH) : this.buildCircular(d, out);
  }

  private invalidate() {
    this.stale = true;
    if (this.visible) this.render();
  }

  /** Zooms keeping the middle of what is on screen in the middle. */
  private zoomTo(zoom: number) {
    const a = this.area;
    const cx = a.scrollWidth ? (a.scrollLeft + a.clientWidth / 2) / a.scrollWidth : 0.5;
    const cy = a.scrollHeight ? (a.scrollTop + a.clientHeight / 2) / a.scrollHeight : 0.5;
    this.ctx.setOptions({ mapZoom: zoom });
    a.scrollLeft = cx * a.scrollWidth - a.clientWidth / 2;
    a.scrollTop = cy * a.scrollHeight - a.clientHeight / 2;
  }

  private isLinear() {
    return this.ctx.options.linearMap || !this.ctx.store.data.circular;
  }

  render() {
    // A redraw would leave the field over nothing: what was typed is kept.
    this.finishRename(true);
    this.hoverRegion(null);
    this.stale = false;
    this.nameEl = null;
    const o = this.ctx.options;
    for (const [k, b] of Object.entries(this.chips)) {
      const on = !!o[k as "features"];
      b.setAttribute("aria-pressed", String(on));
      b.classList.toggle("sv-chip-off", !on);
    }
    const linear = this.isLinear();
    this.modeButtons.circular.setAttribute("aria-pressed", String(!linear));
    this.modeButtons.linear.setAttribute("aria-pressed", String(linear));
    this.modeButtons.circular.disabled = !this.ctx.store.data.circular;
    this.rotateWrap.hidden = linear;
    this.sliders.rotate.value = String(o.mapRotation);
    this.sliders.zoom.value = String(zoomToSlider(o.mapZoom));
    this.sliders.label.value = String(o.labelSize);
    this.enzymeControls.update();
    this.proteinSelect.value = o.proteinDetail;
    this.proteinSelect.disabled = !o.mapRegions;

    const d = this.ctx.store.data;
    this.chips.mapGc.title = gcChipTitle(`the ${gcWindowText(overviewWindow(d.sequence.length))} around each position`, false);
    // Top-level/all only changes nested regions; independent overlaps stay in both.
    this.proteinSelect.hidden = !o.features || !o.mapRegions || !d.features.some(f => layoutRegions(regionsOf(f)).some(r => r.depth > 0));
    const { cutsites, regions } = this.menuButtons;
    cutsites.replaceChildren(enzymeSummary(o), iconSvg("chevronDown", 12));
    regions.replaceChildren(o.proteinDetail === "all" ? "All" : "Top level", iconSvg("chevronDown", 12));
    regions.hidden = this.proteinSelect.hidden;
    regions.parentElement?.classList.toggle("sv-chip-joined", !regions.hidden);
    if (regions.hidden && regions.getAttribute("aria-expanded") === "true") this.closeMenu?.();
    this.shapes = new Map();
    this.focused = [];
    this.imageButton.disabled = !d.sequence.length;
    if (!d.sequence.length) {
      this.svgHost.replaceChildren(h("div", { class: "sv-empty" }, "This sequence is empty. Switch to the Sequence tab and type or paste bases."));
      this.svg = null;
      return;
    }
    const out = newDrawing();
    const svg = linear ? this.buildLinear(d, out, Math.max(480, (this.area.clientWidth || 900) * o.mapZoom - 40)) : this.buildCircular(d, out);
    ({ shapes: this.shapes, sel: this.selLayer, geom: this.geom, nameEl: this.nameEl } = out);
    this.svg = svg;
    this.svgHost.replaceChildren(svg, ...out.cutGroups.values());
    // Zoom enlarges the drawing inside the scrollable area.
    this.svgHost.style.width = linear ? "" : `${o.mapZoom * 100}%`;
    this.svgHost.style.height = linear ? "" : `${o.mapZoom * 100}%`;
    this.svgHost.classList.toggle("sv-map-svg-linear", linear);
    this.renderSelection();
  }

  // ---------- circular ----------

  private buildCircular(d: SeqData, out: Drawing): SVGSVGElement {
    const o = this.ctx.options;
    const n = d.sequence.length;
    const rot = o.mapRotation;
    const ang = (boundary: number) => (boundary / n) * 360 + rot;
    const styles = featureStyles(d);
    const sans = fontStack("sans");
    const mono = fontStack("mono");
    const labelPx = 10.5 * (o.labelSize / 8);
    const gap = labelPx * 1.32;
    const labelFont = (w: number) => `${w} ${labelPx}px ${sans}`;
    const cutFont = `400 ${labelPx * CUT_SCALE}px ${mono}`;
    const markFont = `400 ${labelPx * CUT_SCALE * METHYL_SCALE}px ${mono}`;
    const pad = Math.max(1, n * 0.002);

    // Feature lanes, outermost first. Features that only touch share a lane.
    const feats = o.features ? d.features : [];
    const lanes = assignLanes(
      feats.map(f => ({ item: f, start: f.start, end: (f.end + 1) % n || n })),
      n,
      0
    );
    const laneCount = Math.max(1, ...Array.from(lanes.values()).map(l => l + 1));
    const innermost = BAND_OUT - (laneCount - 1) * LANE_STEP - BAND;
    // ORF lanes, going inwards from the features; the ruler sits inside them.
    const orfList = o.orfs ? orfs(d, o.orfOptions) : [];
    const oLanes = assignLanes(
      orfList.map(x => ({ item: x, start: x.start, end: (x.end + 1) % n || n })),
      n,
      pad
    );
    const oLaneCount = orfList.length ? Math.max(...Array.from(oLanes.values())) + 1 : 0;
    // GC inside the features and ORFs (whose last lane ends at `inner`), then the ruler.
    const inner = innermost - oLaneCount * ORF_STEP;
    const gcMid = inner - GC_GAP - GC_RING / 2;
    const rulerOut = o.mapGc ? gcMid - GC_RING / 2 - GC_GAP + 1 : innermost - (oLaneCount ? oLaneCount * ORF_STEP + 3 : 0);

    // Primer lanes, going outwards.
    const primers = o.primers ? d.primers : [];
    const pLanes = assignLanes(
      primers.map(p => ({ item: p, start: p.start, end: (p.end + 1) % n || n })),
      n,
      pad
    );
    const pLaneCount = primers.length ? Math.max(...Array.from(pLanes.values())) + 1 : 0;
    const outer = pLaneCount ? PRIMER_R + (pLaneCount - 1) * PRIMER_STEP + 4 : BAND_OUT;
    const tickOut = outer + 9;
    // What is drawn on the circle: the ruler's numbers (20 in from its ticks), the GC ring,
    // ORFs and features inside, primers and cut-site ticks outside.
    const ring = {
      inner: Math.min(innermost, inner, o.mapGc ? gcMid - GC_RING / 2 : Infinity, o.ruler ? rulerOut - 27 : Infinity),
      outer: o.cutsites ? tickOut : outer
    };
    const knee = tickOut + 10;
    const rLab = knee + 21;

    const root = s("g");
    const sel = s("g", { class: "sv-map-sel" });
    root.appendChild(sel);
    out.sel = sel;

    // Backbone and ruler.
    root.appendChild(s("circle", { cx: 0, cy: 0, r: BAND_OUT - BAND / 2, fill: "none", class: "sv-map-backbone" }));
    // The room left in the middle, for the name: inside the ruler's numbers, wherever they
    // stand, so turning the map doesn't wrap the name again.
    let middle = ring.inner;
    if (o.ruler) {
      const step = niceStep(n, 6);
      const minor = step / 5 >= 1 ? step / 5 : step;
      const ticks = s("g", { class: "sv-map-tick" });
      const tickLabels = s("g", { class: "sv-map-ticklabel", "font-size": 9.5, "text-anchor": "middle", "dominant-baseline": "central", "font-family": mono });
      const tr = rulerOut - 1;
      for (let p = minor; p < n; p += minor) {
        const major = Math.abs(p / step - Math.round(p / step)) < 1e-9;
        const a = ang(p);
        ticks.appendChild(s("line", { x1: f1(pt(a, tr)[0]), y1: f1(pt(a, tr)[1]), x2: f1(pt(a, tr - (major ? 8 : 4))[0]), y2: f1(pt(a, tr - (major ? 8 : 4))[1]) }));
        if (major) {
          const [x, y] = pt(a, tr - 20);
          tickLabels.appendChild(s("text", { x: f1(x), y: f1(y) }, fmt(p)));
          middle = Math.min(middle, tr - 20 - Math.hypot(textWidth(fmt(p), `9.5px ${mono}`) / 2, 6));
        }
      }
      root.append(ticks, tickLabels);
    }

    const labels: LabelItem[] = [];
    const arcLabels = s("g", { "font-size": labelPx, "dominant-baseline": "central" });
    const defs = s("defs");
    root.appendChild(defs);

    // Features.
    const featureLayer = s("g");
    const regionLayer = s("g");
    const touching = arrowNeighbours(feats, f => lanes.get(f) ?? 0, n);
    const headOf = (g: SeqFeature, r1: number, r2: number) => headAngle(((rangeLength(g, n) / n) * 360), (r1 + r2) / 2, g.strand);
    feats.forEach((f, i) => {
      const lane = lanes.get(f) ?? 0;
      const r2 = BAND_OUT - lane * LANE_STEP;
      const r1 = r2 - BAND;
      const a0 = ang(f.start);
      const a1 = ang(f.end + 1);
      // Features that touch meet: an arrowhead sits in a notch in its neighbour.
      const nb = touching.get(f);
      const notch: [number, number] = [nb?.before ? headOf(nb.before, r1, r2) : 0, nb?.after ? headOf(nb.after, r1, r2) : 0];
      const st = styles.get(f.id)!;
      const shape = arcShape(a0, a1, r1, r2, f.strand, 9, notch);
      const path = s(
        "path",
        { d: shape, fill: st.fill, class: "sv-map-feature", "data-kind": "feature", "data-id": f.id },
        s("title", null, `${f.name} · ${f.type} · ${fmtRange(f.start + 1, f.end + 1)} (${fmt(rangeLength(f, n))} bp)`)
      );
      featureLayer.appendChild(path);
      addShape(out, `feature:${f.id}`, path);
      // Regions of the protein: stripes along the CDS's outer edge, cut to its shape.
      const regionRows = layoutRegions(regionsOf(f), o.mapRegions ? o.proteinDetail : "none");
      const room = stripeRoom(Math.max(0, ...regionRows.map(r => r.lane + 1)));
      const clip = `sv-region-clip-${i}`;
      if (regionRows.length) defs.appendChild(s("clipPath", { id: clip }, s("path", { d: shape })));
      for (const { region, index, lane: regionLane } of regionRows) {
        const [rOut, rIn] = stripeDepth(regionLane).map(v => r2 - v);
        const color = regionColor(region);
        for (const piece of regionSpans(f, region, n)) {
          const sweep = (rangeLength(piece, n) / n) * 360;
          const hair = Math.min((STRIPE_HAIR / (2 * Math.PI * r2)) * 360, sweep * 0.2);
          const stripe = stripeShape(arcShape(ang(piece.start) + hair, ang(piece.start) + sweep - hair, rIn, rOut, 0), clip, f, index, color, mapRegionTitle(region, f));
          regionLayer.appendChild(stripe);
          addShape(out, `feature:${f.id}:region:${index}`, stripe);
        }
        // Its leader starts at its own stripe, crossing any stripe nearer the edge.
        const range = regionRange(f, region, n);
        if (range) labels.push({ angle: ang(range.start) + rangeLength(range, n) / n * 180, r: rOut, text: region.name, kind: "feature", id: f.id, region: index, color, title: mapRegionTitle(region, f), width: textWidth(region.name, labelFont(400)), y: 0, ly: 0 });
      }
      // Bases a feature in parts skips (introns): a thin line instead of the band. On screen
      // the band is covered there; an image, whose background may be transparent, cuts it out.
      const gaps = featureGaps(f, n);
      if (gaps.length && out.image) {
        const ring = `M0,${-(r2 + 3)} A${r2 + 3},${r2 + 3} 0 1 1 0,${r2 + 3} A${r2 + 3},${r2 + 3} 0 1 1 0,${-(r2 + 3)} Z M0,${-(r1 - 3)} A${r1 - 3},${r1 - 3} 0 1 1 0,${r1 - 3} A${r1 - 3},${r1 - 3} 0 1 1 0,${-(r1 - 3)} Z`;
        const holes = gaps.map(gap => arcShape(ang(gap.start), ang(gap.end + 1), r1 - 0.5, r2 + 0.5, 0)).join(" ");
        defs.appendChild(s("clipPath", { id: `sv-gap-clip-${i}` }, s("path", { d: `${ring} ${holes}`, "clip-rule": "evenodd" })));
        path.setAttribute("clip-path", `url(#sv-gap-clip-${i})`);
      }
      for (const gap of gaps) {
        const g0 = ang(gap.start);
        const g1 = ang(gap.end + 1);
        if (!out.image) featureLayer.appendChild(s("path", { d: arcShape(g0, g1, r1 - 0.5, r2 + 0.5, 0), style: "fill:var(--panel)", "pointer-events": "none" }));
        featureLayer.appendChild(s("path", { d: arcPath(g0, g1, (r1 + r2) / 2, false), fill: "none", stroke: st.fill, "stroke-width": 2, "pointer-events": "none" }));
      }
      // The name runs along the middle of what its regions' stripes leave of the band.
      const rName = r1 + (BAND - room) / 2;
      const band = longestFeatureBand(f, gaps, n);
      const fraction = rangeLength(band, n) / n;
      const mid = (ang(band.start) + fraction * 180) % 360;
      const arcLen = fraction * 2 * Math.PI * rName;
      const tw = textWidth(f.name, labelFont(600));
      if (arcLen > tw + 14 && fitsAcross(labelPx, BAND, room)) {
        const flip = mid > 90 && mid < 270;
        const pid = `sv-arc-${i}`;
        defs.appendChild(s("path", { id: pid, d: arcPath(ang(band.start), ang(band.end + 1), rName, flip) }));
        arcLabels.appendChild(
          s(
            "text",
            { "font-weight": 600, fill: st.text, class: "sv-map-arctext", "data-kind": "feature", "data-id": f.id },
            s("textPath", { href: `#${pid}`, startOffset: "50%", "text-anchor": "middle" }, f.name)
          )
        );
      } else {
        const text = shortLabel(f.name);
        labels.push({ angle: mid, r: r2, text, kind: "feature", id: f.id, color: st.fill, width: textWidth(text, labelFont(600)), y: 0, ly: 0 });
      }
    });
    root.append(featureLayer, regionLayer);
    root.appendChild(arcLabels);

    // ORFs: thin arcs with arrowheads, coloured by frame.
    const orfLayer = s("g");
    for (const x of orfList) {
      const r2 = innermost - 3 - (oLanes.get(x) ?? 0) * ORF_STEP;
      const path = s(
        "path",
        { d: arcShape(ang(x.start), ang(x.end + 1), r2 - ORF_BAND, r2, x.strand, 6), class: `sv-map-orf sv-orf-${x.strand === 1 ? "f" : "r"}${x.frame + 1}`, "data-kind": "orf", "data-id": x.id },
        s("title", null, `${orfTitle(x)} · ${fmtRange(x.start + 1, x.end + 1)}`)
      );
      orfLayer.appendChild(path);
      addShape(out, `orf:${x.id}`, path);
    }
    root.appendChild(orfLayer);

    if (o.mapGc) {
      const ring = s("g", { class: "sv-map-gc", fill: "none", "stroke-width": GC_RING });
      for (const run of gcRunsAlong(d, true)) {
        const whole = run.a === 0 && run.b === n - 1;
        ring.appendChild(whole ? gcShape("circle", { cx: 0, cy: 0, r: gcMid }, run) : gcShape("path", { d: arcPath(ang(run.a), ang(run.b + 1), gcMid, false) }, run));
      }
      root.appendChild(ring);
    }

    // Primers.
    const primerLayer = s("g");
    for (const p of primers) {
      const lane = pLanes.get(p) ?? 0;
      const r = PRIMER_R + lane * PRIMER_STEP;
      const a0 = ang(p.start);
      const a1 = ang(p.end + 1);
      const path = s(
        "path",
        { d: arcShape(a0, a1, r - 2.5, r + 2.5, p.strand, 6), class: "sv-map-primer", "data-kind": "primer", "data-id": p.id },
        s("title", null, `${p.name} · primer · ${fmtRange(p.start + 1, p.end + 1)}`)
      );
      const own = primerColors(p).color;
      if (own) path.style.setProperty("--pc", own);
      primerLayer.appendChild(path);
      addShape(out, `primer:${p.id}`, path);
      let span = a1 - a0;
      if (span <= 0) span += 360;
      const text = shortLabel(p.name);
      labels.push({ angle: (a0 + span / 2) % 360, r: r + 3, text, kind: "primer", id: p.id, color: own, strand: p.strand === -1 ? -1 : 1, width: textWidth(text, labelFont(500)), y: 0, ly: 0 });
    }
    root.appendChild(primerLayer);

    // Cut sites.
    if (o.cutsites) {
      const cuts = s("g", { class: "sv-map-cut" });
      for (const c of cutSites(d, o)) {
        const a = ang(c.cut);
        const [x1, y1] = pt(a, BAND_OUT);
        const [x2, y2] = pt(a, tickOut);
        const unique = c.cuts === 1;
        const tick = s("line", { x1: f1(x1), y1: f1(y1), x2: f1(x2), y2: f1(y2), class: [unique ? "sv-map-unique" : "", c.methylation?.blocked ? "sv-map-blocked" : ""].join(" ").trim() || undefined });
        cuts.appendChild(tick);
        addShape(out, `cutsite:${c.id}`, tick);
        labels.push({
          angle: ((a % 360) + 360) % 360,
          r: tickOut,
          text: c.enzyme,
          kind: "cutsite",
          id: c.id,
          unique,
          title: cutTitle(c),
          site: c,
          width: cutLabelWidth(c, cutFont, markFont),
          y: 0,
          ly: 0
        });
      }
      root.appendChild(cuts);
    }

    // Outside labels.
    let minX = -knee;
    let maxX = knee;
    let minY = -knee;
    let maxY = knee;
    for (const l of labels) l.angle = ((l.angle % 360) + 360) % 360;
    // Only as many labels as fit beside the map: features first (largest first), then
    // primers, then enzymes that cut once, then the rest. The others stay reachable from
    // the outline and by hovering.
    const capacity = Math.max(8, Math.floor((2.4 * rLab) / gap));
    const featureSize = new Map(feats.map(f => [f.id, rangeLength(f, n)]));
    const rank = (l: LabelItem) => (l.kind === "feature" ? 0 : l.kind === "primer" ? 1 : l.unique ? 2 : 3);
    const fit = (side: LabelItem[]) => {
      if (side.length <= capacity) return side;
      const keep = new Set([...side].sort((a, b) => rank(a) - rank(b) || (featureSize.get(b.id) ?? 0) - (featureSize.get(a.id) ?? 0)).slice(0, capacity));
      return side.filter(l => keep.has(l));
    };
    const right = fit(labels.filter(l => l.angle < 180));
    const left = fit(labels.filter(l => l.angle >= 180));
    const leaders = s("g", { fill: "none", class: "sv-map-leader" });
    // Features get a chip, regions a square of their colour, and primers an arrow.
    const gs = glyphSize(labelPx);
    const gg = glyphGap(labelPx);
    const cp = chipPad(labelPx);
    const texts = s("g", { "font-size": labelPx, "dominant-baseline": "central" });
    for (const [side, sgn] of [
      [right, 1],
      [left, -1]
    ] as const) {
      for (const l of side) l.y = -rLab * Math.cos((l.angle * Math.PI) / 180);
      layoutLabels(side, gap);
      for (const l of side) {
        const dy = l.ly;
        const p0 = pt(l.angle, l.r);
        const k = pt(l.angle, knee);
        let x = sgn * Math.sqrt(Math.max(rLab * rLab - dy * dy, 34 * 34));
        x = sgn > 0 ? Math.max(x, k[0] + 6) : Math.min(x, k[0] - 6);
        const colour = l.color ? `--lc:${l.color}` : undefined;
        const shapeKey = `${l.kind}:${l.id}${l.region === undefined ? "" : `:region:${l.region}`}`;
        const leader = s("polyline", { points: `${P(p0)} ${P(k)} ${f1(x)},${f1(dy)}`, class: `sv-map-leader-${l.region !== undefined ? "region" : l.kind}`, style: colour });
        leaders.appendChild(leader);
        if (l.kind === "cutsite" || l.region !== undefined) addShape(out, shapeKey, leader);
        const gx = x + sgn * 4;
        const chip = l.kind === "feature" && l.region === undefined ? labelChip(l, gx, dy, l.width, labelPx, sgn) : null;
        const mark = chip ?? labelGlyph(l, gx, dy, gs, sgn);
        if (mark) texts.appendChild(mark);
        if (chip || l.region !== undefined) addShape(out, shapeKey, mark!);
        const tx = chip ? gx + sgn * cp : mark ? gx + sgn * (gs + gg) : gx;
        const t = s(
          "text",
          { x: f1(tx), y: f1(dy), "text-anchor": sgn > 0 ? "start" : "end", class: labelClass(l), style: colour, "data-kind": l.kind, "data-id": l.id, "data-region": l.region },
          l.text,
          l.site ? methylMark(l.site, labelPx * CUT_SCALE) : null,
          l.title ? s("title", null, l.title) : null
        );
        texts.appendChild(t);
        addShape(out, shapeKey, t);
        const end = tx + sgn * (l.width + (chip ? cp : 0));
        minX = Math.min(minX, gx, end);
        maxX = Math.max(maxX, gx, end);
        minY = Math.min(minY, dy - gap / 2);
        maxY = Math.max(maxY, dy + gap / 2);
      }
    }
    root.append(leaders, texts);

    // Name in the middle, inside the ruler's numbers and wrapped to fit (`layoutName`), and
    // renamed by a double-click (`startRename`).
    const fitted = this.fitName(d.name, middle - 4, sans);
    out.nameEl = s(
      "text",
      { "text-anchor": "middle", "font-size": f1(fitted.size), "font-weight": 600, class: "sv-map-name" },
      fitted.lines.map(l => s("tspan", { x: 0, y: f1(l.y) }, l.text)),
      s("title", null, fitted.cut ? `${d.name} · double-click to rename` : "Double-click to rename")
    );
    root.appendChild(out.nameEl);
    root.appendChild(s("text", { x: 0, y: f1(fitted.lengthY), "text-anchor": "middle", "font-size": LENGTH_SIZE, class: "sv-map-size" }, `${fmt(n)} bp`));

    const m = 10;
    const vb = [minX - m, minY - m, maxX - minX + 2 * m, maxY - minY + 2 * m];
    const svg = s("svg", { viewBox: vb.map(f1).join(" "), class: "sv-map-svgel", role: "img", "aria-label": `Circular map of ${d.name}`, "font-family": sans }, root);
    out.geom = { n, rotation: rot, circular: true, ring };
    return svg;
  }

  // ---------- linear ----------

  private buildLinear(d: SeqData, out: Drawing, width: number): SVGSVGElement {
    const o = this.ctx.options;
    const n = d.sequence.length;
    const styles = featureStyles(d);
    const sans = fontStack("sans");
    const mono = fontStack("mono");
    const labelPx = 10.5 * (o.labelSize / 8);
    const m = 24;
    const scale = (width - 2 * m) / n;
    const X = (p: number) => m + p * scale;
    const labelFont = (w: number) => `${w} ${labelPx}px ${sans}`;
    const cp = chipPad(labelPx);
    const cutFont = `400 ${labelPx * CUT_SCALE}px ${mono}`;
    const markFont = `400 ${labelPx * CUT_SCALE * METHYL_SCALE}px ${mono}`;
    const swatch = glyphSize(labelPx);
    const swatchOffset = swatch + glyphGap(labelPx);
    const step = Math.max(14, labelPx * 1.12 + 4);
    const label = (name: string, x: number, mark: Omit<LinearMapLabel, "text" | "textWidth">): LinearLabel<LinearMapLabel> => {
      const region = mark.region !== undefined;
      const font = mark.kind === "cutsite" ? cutFont : labelFont(region ? 400 : mark.kind === "primer" ? 500 : 600);
      const extra = region ? swatchOffset : mark.kind === "feature" ? 2 * cp : 0;
      const max = maxLinearLabelWidth(width) - extra;
      let text = name;
      let w = textWidth(text, font);
      if (w > max) {
        const chars = Array.from(name);
        let lo = 0, hi = chars.length;
        while (hi - lo > 1) {
          const mid = Math.floor((lo + hi) / 2);
          const short = `${chars.slice(0, mid).join("").trimEnd()}…`;
          if (textWidth(short, font) <= max) lo = mid;
          else hi = mid;
        }
        text = `${chars.slice(0, lo).join("").trimEnd()}…`;
        w = textWidth(text, font);
      }
      // The "m" after a blocked site's name is measured with it.
      if (mark.site?.methylation?.blocked) w += textWidth(METHYL_MARK, markFont) + 1;
      return { item: { ...mark, text, textWidth: w }, x, width: w + extra };
    };

    // Keep the cut ticks next to the backbone and pack primer arrows by their binding
    // spans. Label rows are independent of the height or width of those marks.
    const cuts = o.cutsites ? cutSites(d, o) : [];
    const cutGroups = groupLinearCutSites(cuts, scale);
    const cutLabels = cutGroups.map((sites): LinearLabel<LinearMapLabel | LinearCutGroup> => {
      const first = sites[0];
      if (sites.length === 1) return label(first.enzyme, X(first.cut), {
        kind: "cutsite", id: first.id, unique: first.cuts === 1, title: cutTitle(first), from: 0, site: first
      });
      const text = `${fmt(sites.length)} sites`;
      return {
        item: { kind: "cut-group", id: first.id, text, sites },
        x: X((first.cut + sites[sites.length - 1].cut) / 2),
        width: textWidth(text, cutFont) + 10
      };
    });
    const cutLayout = layoutLinearLabels(cutLabels, width, step);
    const cutSpace = cuts.length ? cutLayout.height + 6 : 0;
    const primers = o.primers ? d.primers : [];
    const primerLanes = assignLanes(primers.map(p => ({ item: p, start: p.start, end: p.end + 1 })), n, 1.5 / scale);
    const primerLaneCount = Math.max(0, ...Array.from(primerLanes.values(), l => l + 1));
    const primerBands = primers.map(p => ({
      p, pieces: rangePieces(p, n), offset: (primerLaneCount - 1 - primerLanes.get(p)!) * PRIMER_STEP
    }));
    const primerLayout = layoutLinearLabels(primerBands.map(({ p, pieces, offset }) => {
      const blockers = offset ? primerBands.flatMap(b => b.offset < offset ? b.pieces : []) : [];
      return label(p.name, X(exposedCentre(pieces, blockers)), {
        kind: "primer", id: p.id, color: primerColors(p).color, title: `${p.name} · primer`, from: offset
      });
    }), width, step);
    const primerOrigin = 8 + primerLayout.height;
    const primerHeight = primerLaneCount ? 8 + (primerLaneCount - 1) * PRIMER_STEP : 0;
    const baseY = primerOrigin + primerHeight + cutSpace;

    // Inline feature names leave the space below their lane to regions and short features.
    const feats = o.features ? d.features : [];
    const lanes = assignLanes(
      feats.map(f => ({ item: f, start: f.start, end: f.end + 1 })),
      n,
      0
    );
    const laneCount = Math.max(0, ...Array.from(lanes.values(), l => l + 1));
    const laneNames: LinearLabel<LinearMapLabel>[][] = Array.from({ length: laneCount }, () => []);
    const featureBands = feats.map(f => {
      const lane = lanes.get(f)!;
      const names = laneNames[lane];
      const regionRows = layoutRegions(regionsOf(f), o.mapRegions ? o.proteinDetail : "none");
      const regions = regionRows.flatMap(row => {
        const pieces = regionSpans(f, row.region, n).flatMap(sp => rangePieces(sp, n));
        return pieces.length ? [{ ...row, pieces }] : [];
      });
      for (const { region, pieces, index, lane } of regions) {
        const blockers = lane ? regions.flatMap(r => r.lane < lane ? r.pieces : []) : [];
        names.push(label(region.name, X(exposedCentre(pieces, blockers)), {
          kind: "feature", id: f.id, region: index, color: regionColor(region),
          title: mapRegionTitle(region, f), from: -stripeDepth(lane)[0]
        }));
      }
      const room = stripeRoom(Math.max(0, ...regions.map(r => r.lane + 1)));
      const pieces = rangePieces(f, n);
      const piece = widestPiece(f.locations?.length ? f.locations.flatMap(r => rangePieces(r, n)) : pieces);
      const nameX = X(pieceCentre(piece));
      const inline = (piece.end - piece.start + 1) * scale > textWidth(f.name, labelFont(600)) + 16 && fitsAcross(labelPx, 16, room);
      const title = `${f.name} · ${f.type} · ${fmtRange(f.start + 1, f.end + 1)}`;
      const style = styles.get(f.id)!;
      if (!inline) {
        names.push(label(f.name, nameX, { kind: "feature", id: f.id, color: style.fill, title, from: 0 }));
      }
      return { f, pieces, regions, lane, room, nameX, inline, title, style };
    });
    const featureLayouts = laneNames.map(names => layoutLinearLabels(names, width, step));
    // The ruler's numbers sit between the backbone and the features, and GC under them.
    const gcTop = baseY + (o.ruler ? 22 : 8);
    const laneY: number[] = [gcTop + (o.mapGc ? GC_RING + 2 * GC_GAP : 0)];
    featureLayouts.forEach((layout, lane) => laneY.push(laneY[lane] + 16 + layout.height + 4));
    // ORFs in thin lanes under the features.
    const orfList = o.orfs ? orfs(d, o.orfOptions) : [];
    const oLanes = assignLanes(
      orfList.map(x => ({ item: x, start: x.start, end: (x.end + 1) % n || n })),
      n,
      Math.max(1, 4 / scale)
    );
    const oLaneCount = orfList.length ? Math.max(...Array.from(oLanes.values())) + 1 : 0;
    const orfTop = laneY[laneCount];
    const height = orfTop + oLaneCount * ORF_STEP + 8;

    const root = s("g");
    const sel = s("g", { class: "sv-map-sel" });
    root.appendChild(sel);
    out.sel = sel;

    root.appendChild(s("line", { x1: X(0), y1: baseY, x2: X(n), y2: baseY, class: "sv-map-backbone" }));
    if (o.mapGc) {
      const band = s("g", { class: "sv-map-gc", "stroke-width": GC_RING });
      const y = f1(gcTop + GC_RING / 2);
      for (const run of gcRunsAlong(d, false)) band.appendChild(gcShape("line", { x1: f1(X(run.a)), x2: f1(Math.max(X(run.b + 1), X(run.a) + 0.5)), y1: y, y2: y }, run));
      root.appendChild(band);
    }
    if (o.ruler) {
      const step = niceStep(n, Math.max(4, Math.floor(width / 110)));
      const ticks = s("g", { class: "sv-map-tick" });
      const tickLabels = s("g", { class: "sv-map-ticklabel", "font-size": 9.5, "text-anchor": "middle", "font-family": mono });
      for (let p = 0; p <= n; p += step) {
        ticks.appendChild(s("line", { x1: f1(X(p)), y1: baseY, x2: f1(X(p)), y2: baseY + 5 }));
        tickLabels.appendChild(s("text", { x: f1(X(p)), y: baseY + 15 }, fmt(p === 0 ? 1 : p)));
      }
      root.append(ticks, tickLabels);
    }

    const defs = s("defs");
    root.appendChild(defs);
    const featureLayer = s("g", { "font-size": labelPx, "dominant-baseline": "central" });
    const regionLayer = s("g");
    const leaders = s("g", { class: "sv-map-leader sv-map-linear-leaders", "pointer-events": "none" });
    const names = s("g", { class: "sv-map-linear-names", "font-size": labelPx, "dominant-baseline": "central" });
    const drawNames = (placed: PlacedLinearLabel<LinearMapLabel | LinearCutGroup>[], origin: number, sign: 1 | -1) => {
      for (const { item, left, x, width, dir, stem, distance, bend } of placed) {
        const { kind, id, text } = item;
        const group = kind === "cut-group";
        const region = group ? undefined : item.region;
        const type = group ? "cutsite" : region !== undefined ? "region" : kind;
        const y = origin + sign * distance;
        const style = !group && item.color ? `--lc:${item.color}` : undefined;
        const points = [[x, origin + (group ? 0 : item.from)]];
        if (bend) points.push([x, origin + sign * bend.from], [stem, origin + sign * bend.to]);
        if (dir) points.push([stem, y], [left + (dir < 0 ? width : 0) - 2 * dir, y]);
        else points.push([stem, y - sign * (step / 2 - 1.5)]);
        const leader = s("polyline", { points: points.map(p => p.map(f1).join(",")).join(" "), class: `sv-map-leader-${type}`, style, "data-id": id, "data-region": region, "data-cut-group": group ? id : undefined });
        leaders.appendChild(leader);
        if (group) {
          const height = step - 4;
          // An image has nothing to press: the count is drawn as the button looks.
          if (out.image) {
            // A text takes its parent's baseline (document.css) and WebKit doesn't pass it down through a group, so this one says it.
            names.appendChild(s("g", { class: "sv-map-cut-count", "font-size": f1(labelPx * CUT_SCALE), "dominant-baseline": "central" }, s("rect", { x: f1(left + 0.5), y: f1(y - height / 2 + 0.5), width: f1(width - 1), height: f1(height - 1), rx: 4 }), s("text", { x: f1(left + width / 2), y: f1(y), "text-anchor": "middle" }, text)));
            continue;
          }
          const button = h("button", {
            type: "button", class: "sv-map-cut-group", "data-cut-group": id, "aria-haspopup": "dialog",
            "aria-label": `Show ${fmt(item.sites.length)} cut sites`,
            style: { left: `${left}px`, top: `${y - height / 2}px`, width: `${width}px`, height: `${height}px`, fontSize: `${labelPx * CUT_SCALE}px` },
            onclick: () => this.openCutGroup(item.sites, button)
          }, text);
          out.cutGroups.set(id, button);
          for (const site of item.sites) {
            addShape(out, `cutsite:${site.id}`, leader);
            addShape(out, `cutsite:${site.id}`, button);
          }
          continue;
        }
        const key = `${kind}:${id}${region === undefined ? "" : `:region:${region}`}`;
        addShape(out, key, leader);

        const chip = kind === "feature" && region === undefined ? labelChip(item, left, y, item.textWidth, labelPx, 1) : null;
        const mark = chip ?? (region !== undefined ? labelGlyph(item, left, y, swatch, 1) : null);
        if (mark) {
          names.appendChild(mark);
          addShape(out, key, mark);
        }
        const label = s("text", { x: f1(left + (chip ? cp : mark ? swatchOffset : 0)), y: f1(y), class: labelClass(item), style, "data-kind": kind, "data-id": id, "data-region": region }, text, item.site ? methylMark(item.site, labelPx * CUT_SCALE) : null, s("title", null, item.title));
        names.appendChild(label);
        addShape(out, key, label);
      }
    };
    // Features that touch meet: an arrowhead sits in a notch in its neighbour.
    // The two ends of the line don't meet, even for a circular sequence.
    const touching = arrowNeighbours(feats, f => lanes.get(f)!, n + 1);
    // The arrowhead of a feature, from the width of the piece it is drawn on.
    const headOf = (g: SeqFeature) => {
      const w = g.strand === 1 ? X(g.end + 1) - X(g.start <= g.end ? g.start : 0) : X(g.start <= g.end ? g.end + 1 : n) - X(g.start);
      return Math.min(8, Math.max(1.5, w) * 0.5);
    };
    featureBands.forEach(({ f, pieces, lane, style: st, regions, room, nameX, inline, title }, i) => {
      const y = laneY[lane];
      const nb = touching.get(f);
      const shapes: string[] = [];
      for (const { start: a, end } of pieces) {
        const b = end + 1;
        const x1 = X(a);
        const x2 = Math.max(X(b), x1 + 1.5);
        const head = Math.min(8, (x2 - x1) * 0.5);
        const atStart = a === f.start;
        const atEnd = b === f.end + 1;
        const dpath = barPath(
          x1,
          x2,
          y,
          16,
          { left: f.strand === -1 && atStart ? head : 0, right: f.strand === 1 && atEnd ? head : 0 },
          { left: atStart && nb?.before ? headOf(nb.before) : 0, right: atEnd && nb?.after ? headOf(nb.after) : 0 }
        );
        const path = s("path", { d: dpath, fill: st.fill, class: "sv-map-feature", "data-kind": "feature", "data-id": f.id }, s("title", null, title));
        featureLayer.appendChild(path);
        addShape(out, `feature:${f.id}`, path);
        shapes.push(dpath);
      }
      // Regions: stripes along the bottom of the bar, cut to its shape, with names in rows below.
      const clip = `sv-region-clip-${i}`;
      if (regions.length) defs.appendChild(s("clipPath", { id: clip }, ...shapes.map(d => s("path", { d }))));
      for (const { region, index, lane: regionLane, pieces: parts } of regions) {
        const key = `feature:${f.id}:region:${index}`;
        const [yOut, yIn] = stripeDepth(regionLane).map(v => y + 16 - v);
        for (const g of parts) {
          const hair = Math.min(STRIPE_HAIR, (X(g.end + 1) - X(g.start)) * 0.2);
          const sx1 = X(g.start) + hair;
          const sx2 = Math.max(sx1 + 0.5, X(g.end + 1) - hair);
          const stripe = stripeShape(`M${f1(sx1)},${f1(yIn)} H${f1(sx2)} V${f1(yOut)} H${f1(sx1)} Z`, clip, f, index, regionColor(region), mapRegionTitle(region, f));
          regionLayer.appendChild(stripe);
          addShape(out, key, stripe);
        }
      }
      // On screen the band is covered where the feature skips bases; an image cuts it out.
      const gaps = featureGaps(f, n).flatMap(gap => rangePieces(gap, n));
      if (gaps.length && out.image) {
        const lane = `M${f1(X(0) - 12)},${y - 3} H${f1(X(n) + 12)} V${y + 19} H${f1(X(0) - 12)} Z`;
        const holes = gaps.map(g => `M${f1(X(g.start))},${y - 0.5} H${f1(X(g.end + 1))} V${y + 16.5} H${f1(X(g.start))} Z`).join(" ");
        defs.appendChild(s("clipPath", { id: `sv-gap-clip-${i}` }, s("path", { d: `${lane} ${holes}`, "clip-rule": "evenodd" })));
        for (const band of featureLayer.querySelectorAll(`.sv-map-feature[data-id="${CSS.escape(f.id)}"]`)) band.setAttribute("clip-path", `url(#sv-gap-clip-${i})`);
      }
      for (const g of gaps) {
        const gx1 = X(g.start);
        const gx2 = X(g.end + 1);
        if (!out.image) featureLayer.appendChild(s("rect", { x: f1(gx1), y: y - 0.5, width: f1(gx2 - gx1), height: 17, style: "fill:var(--panel)", "pointer-events": "none" }));
        featureLayer.appendChild(s("line", { x1: f1(gx1), x2: f1(gx2), y1: y + 8, y2: y + 8, stroke: st.fill, "stroke-width": 2, "pointer-events": "none" }));
      }
      if (inline) {
        featureLayer.appendChild(s("text", { x: f1(nameX), y: f1(y + (16 - room) / 2), "text-anchor": "middle", "font-weight": 600, fill: st.text, class: "sv-map-arctext", "data-kind": "feature", "data-id": f.id }, f.name));
      }
    });
    featureLayouts.forEach((layout, lane) => drawNames(layout.labels, laneY[lane] + 16, 1));
    root.append(featureLayer, leaders, regionLayer, names);

    const orfLayer = s("g");
    for (const x of orfList) {
      const y = orfTop + (oLanes.get(x) ?? 0) * ORF_STEP;
      for (const [a, b] of x.start <= x.end ? [[x.start, x.end + 1]] : [[x.start, n], [0, x.end + 1]]) {
        const x1 = X(a);
        const x2 = Math.max(X(b), x1 + 1.5);
        const head = Math.min(5, (x2 - x1) * 0.5);
        const dpath = barPath(x1, x2, y, ORF_BAND, { left: x.strand === -1 && a === x.start ? head : 0, right: x.strand === 1 && b === x.end + 1 ? head : 0 }, { left: 0, right: 0 });
        const path = s("path", { d: dpath, class: `sv-map-orf sv-orf-${x.strand === 1 ? "f" : "r"}${x.frame + 1}`, "data-kind": "orf", "data-id": x.id }, s("title", null, `${orfTitle(x)} · ${fmtRange(x.start + 1, x.end + 1)}`));
        orfLayer.appendChild(path);
        addShape(out, `orf:${x.id}`, path);
      }
    }
    root.appendChild(orfLayer);

    const primerLayer = s("g");
    for (const { p, pieces, offset } of primerBands) {
      const y = primerOrigin + offset;
      const own = primerColors(p).color;
      for (const piece of pieces) {
        const a = X(piece.start);
        const b = Math.max(a + 1.5, X(piece.end + 1));
        const head = Math.min(6, (b - a) / 2);
        const d = barPath(a, b, y, 4, {
          left: p.strand === -1 && piece.start === p.start ? head : 0,
          right: p.strand === 1 && piece.end === p.end ? head : 0
        }, { left: 0, right: 0 });
        const path = s("path", { d, class: "sv-map-primer", style: own ? `--pc:${own}` : undefined, "data-kind": "primer", "data-id": p.id }, s("title", null, `${p.name} · primer`));
        primerLayer.appendChild(path);
        addShape(out, `primer:${p.id}`, path);
      }
    }
    drawNames(primerLayout.labels, primerOrigin, -1);
    root.appendChild(primerLayer);

    const cutLayer = s("g", { class: "sv-map-cut" });
    const cutOrigin = baseY - 6;
    drawNames(cutLayout.labels, cutOrigin, -1);
    for (const sites of cutGroups) {
      const group = sites.length > 1 ? sites[0].id : undefined;
      const open = group ? (e: MouseEvent) => {
        e.preventDefault();
        const button = out.cutGroups.get(group);
        if (button) this.openCutGroup(sites, button);
      } : undefined;
      for (const c of sites) {
        const x = f1(X(c.cut));
        const tick = s("line", {
          x1: x, x2: x, y1: cutOrigin, y2: baseY, class: [c.cuts === 1 ? "sv-map-unique" : "", c.methylation?.blocked ? "sv-map-blocked" : ""].join(" ").trim() || undefined,
          "data-kind": group ? undefined : "cutsite", "data-id": c.id, "data-cut-group": group, onclick: open, oncontextmenu: open
        }, s("title", null, cutTitle(c)));
        cutLayer.appendChild(tick);
        addShape(out, `cutsite:${c.id}`, tick);
      }
    }
    root.appendChild(cutLayer);

    const svg = s("svg", { viewBox: `0 0 ${f1(width)} ${f1(height)}`, width: f1(width), height: f1(height), class: "sv-map-svgel", role: "img", "aria-label": `Linear map of ${d.name}`, "font-family": sans }, root);
    out.geom = { n, rotation: 0, circular: false, x0: m, scale, selTop: 4, selBottom: height - 4 };
    return svg;
  }

  private openCutGroup(sites: CutSite[], button: HTMLButtonElement) {
    button.focus({ preventScroll: true });
    const dlg = this.ctx.openDialog({ title: `${fmt(sites.length)} cut sites`, width: 360 });
    const rows = sites.map(site => {
      const hit = { kind: "cutsite", id: site.id } as const;
      return h("button", {
        type: "button", class: "sv-btn sv-btn-quiet sv-map-cut-site-choice", "data-site": site.id, title: cutTitle(site),
        onclick: (e: MouseEvent) => {
          if (isPickClick(e)) pickSite(this.ctx, site.id, "map");
          else this.selectAnnotation(hit);
          dlg.close();
        },
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          const target = menuTargetAt(this.ctx, hit, null, f => this.selectAnnotation(f), "map");
          dlg.close();
          if (target) this.ctx.contextMenu(target, { x: e.clientX, y: e.clientY }, true);
        }
      }, h("span", null, site.enzyme, site.methylation?.blocked ? h("sup", { class: "sv-methyl-mark" }, "m") : null), h("span", { class: "sv-mono sv-dim" }, site.cut === 0 ? "Before base 1" : `After base ${fmt(site.cut)}`));
    });
    dlg.body.append(h("div", { class: "sv-map-cut-site-choices" }, rows));
  }

  // ---------- selection ----------

  private renderSelection() {
    const layer = this.selLayer;
    const g = this.geom;
    if (!layer || !g || !this.svg) return;
    for (const el of this.focused) el.classList.remove("sv-focused", "sv-related");
    this.focused = [];
    const sel = this.ctx.store.selection;
    const focus = sel.focus;
    if (focus) {
      for (const el of this.shapes.get(`${focus.kind}:${focus.id}${focus.region === undefined ? "" : `:region:${focus.region}`}`) || []) {
        el.classList.add("sv-focused");
        this.focused.push(el);
      }
    }
    // The other sites of the selected or picked enzymes.
    const picked = pickedEnzymes(sel);
    if (picked.length) {
      for (const [key, els] of this.shapes) {
        if (!key.startsWith("cutsite:") || key === `${focus?.kind}:${focus?.id}` || !picked.includes(enzymeOf(key.slice(8)))) continue;
        for (const el of els) {
          if (el.classList.contains("sv-focused") || el.classList.contains("sv-related")) continue;
          el.classList.add("sv-related");
          this.focused.push(el);
        }
      }
    }
    const parts: SVGElement[] = [];
    const ranges = selectedRanges(sel);
    const n = g.n;
    if (g.circular) {
      const ang = (b: number) => (b / n) * 360 + g.rotation;
      for (const range of ranges) {
        const a0 = ang(range.start);
        const a1 = ang(range.end + 1);
        const whole = rangeLength(range, n) >= n;
        parts.push(s("path", { d: whole ? arcShape(0, 359.9, 46, 176, 0) : arcShape(a0, a1, 46, 176, 0), class: "sv-map-wedge" }));
        if (!whole)
          for (const a of [a0, a1]) {
            const [x1, y1] = pt(a, 46);
            const [x2, y2] = pt(a, 176);
            parts.push(s("line", { x1: f1(x1), y1: f1(y1), x2: f1(x2), y2: f1(y2), class: "sv-map-wedge-edge" }));
          }
      }
      if (!ranges.length) {
        const a = ang(sel.caret);
        const [x1, y1] = pt(a, 60);
        const [x2, y2] = pt(a, 170);
        parts.push(s("line", { x1: f1(x1), y1: f1(y1), x2: f1(x2), y2: f1(y2), class: "sv-map-caret" }));
      }
    } else if (g.x0 !== undefined && g.scale !== undefined) {
      const X = (p: number) => g.x0! + p * g.scale!;
      const top = g.selTop ?? 0;
      const bottom = g.selBottom ?? 100;
      for (const range of ranges) {
        const pieces = range.start <= range.end ? [[range.start, range.end + 1]] : [[range.start, n], [0, range.end + 1]];
        for (const [a, b] of pieces) parts.push(s("rect", { x: f1(X(a)), y: f1(top), width: f1(Math.max(1.5, X(b) - X(a))), height: f1(bottom - top), class: "sv-map-wedge" }));
      }
      if (!ranges.length) {
        parts.push(s("line", { x1: f1(X(sel.caret)), y1: top, x2: f1(X(sel.caret)), y2: bottom, class: "sv-map-caret" }));
      }
    }
    layer.replaceChildren(...parts);
  }

  // ---------- renaming ----------

  /** The name's lines inside a circle of `radius`, worked out again only when either changes. */
  private fitName(name: string, radius: number, sans: string): NameLines {
    const key = `${name}|${f1(radius)}|${sans}`;
    if (this.nameFit?.key !== key) this.nameFit = { key, lines: layoutName(name, radius, (text, px) => textWidth(text, `600 ${px}px ${sans}`)) };
    return this.nameFit.lines;
  }

  /**
   * Puts a field over the sequence's name in the middle of the map, with the name selected:
   * Enter or clicking away renames the sequence (not its file), Esc leaves it. False when no
   * name is drawn (the linear map, or the map isn't showing).
   */
  startRename(): boolean {
    const nameEl = this.nameEl;
    const m = this.svg?.getScreenCTM();
    if (!this.visible || !nameEl?.isConnected || !m) return false;
    if (this.renaming) {
      this.renaming.input.focus();
      return true;
    }
    const box = nameEl.getBoundingClientRect();
    const host = this.svgHost.getBoundingClientRect();
    // The name's size on screen, so the field reads as the name itself.
    const px = Number(nameEl.getAttribute("font-size")) * Math.hypot(m.a, m.b);
    const font = `600 ${px}px ${fontStack("sans")}`;
    const cx = box.left + box.width / 2 - host.left;
    const cy = box.top + box.height / 2 - host.top;
    const input = h("input", { class: "sv-map-name-edit", value: this.ctx.store.data.name, spellcheck: "false", autocomplete: "off", "aria-label": "Sequence name" }) as HTMLInputElement;
    input.style.font = font;
    input.style.height = `${f1(px * 1.7)}px`;
    input.style.top = `${f1(cy - px * 0.85)}px`;
    const fit = () => {
      const w = Math.min(Math.max(px * 6, textWidth(input.value, font) + px * 1.6), Math.max(px * 6, host.width - 16));
      input.style.width = `${f1(w)}px`;
      input.style.left = `${f1(cx - w / 2)}px`;
    };
    fit();
    input.addEventListener("input", fit);
    input.addEventListener("keydown", e => {
      // Enter while composing (Japanese, Chinese) picks the characters, not the name.
      if ((e.key !== "Enter" && e.key !== "Escape") || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      this.finishRename(e.key === "Enter");
    });
    input.addEventListener("blur", () => this.finishRename(true));
    this.renaming = { input, nameEl };
    nameEl.style.visibility = "hidden";
    this.svgHost.appendChild(input);
    input.focus();
    input.select();
    return true;
  }

  /** Takes the rename field away, renaming the sequence to what was typed if `save`. */
  private finishRename(save: boolean) {
    const r = this.renaming;
    if (!r) return;
    // First, as taking the field out of the page may blur it, which finishes again.
    this.renaming = null;
    r.input.remove();
    r.nameEl.style.visibility = "";
    if (save) this.ctx.renameSequence(r.input.value);
  }

  // ---------- mouse ----------

  /** Hover is local to the drawing: it never selects bases or changes the document. */
  private hoverRegion(el: Element | null) {
    const hit = this.visible ? el?.closest('[data-kind="feature"][data-region]') : null;
    const id = hit?.getAttribute("data-id");
    const key = hit && id ? `feature:${id}:region:${hit.getAttribute("data-region")}` : null;
    if (key === this.hoveredKey) return;
    for (const shape of this.hovered) shape.classList.remove("sv-map-region-hover");
    for (const shape of this.hoveredParents) shape.classList.remove("sv-map-parent-hover");
    this.hoveredKey = key;
    this.hovered = key ? this.shapes.get(key) ?? [] : [];
    this.hoveredParents = id ? (this.shapes.get(`feature:${id}`) ?? []).filter(shape => shape.classList.contains("sv-map-feature")) : [];
    for (const shape of this.hovered) shape.classList.add("sv-map-region-hover");
    for (const shape of this.hoveredParents) shape.classList.add("sv-map-parent-hover");
  }

  /** A client point in the drawing's units, and how many of them a screen pixel is. */
  private drawingPoint(clientX: number, clientY: number): { p: DOMPoint; px: number } | null {
    const m = this.svg?.getScreenCTM();
    if (!m) return null;
    return { p: new DOMPoint(clientX, clientY).matrixTransform(m.inverse()), px: 1 / (Math.hypot(m.a, m.b) || 1) };
  }

  /**
   * Whether a client point is near the drawn sequence: on the circle's ring (from the ruler to
   * the cut-site ticks) or the linear map's tracks, give or take `NEAR_PX`. Only there does a
   * press on empty space place the cursor; the far corners of the window are not the sequence.
   */
  private nearTrack(clientX: number, clientY: number): boolean {
    const g = this.geom;
    const at = this.drawingPoint(clientX, clientY);
    if (!g || !at) return false;
    const { p } = at;
    const margin = NEAR_PX * at.px;
    if (g.circular) {
      const r = Math.hypot(p.x, p.y);
      return !!g.ring && r >= g.ring.inner - margin && r <= g.ring.outer + margin;
    }
    const x0 = g.x0 ?? 0;
    const x1 = x0 + g.n * (g.scale ?? 1);
    return p.x >= x0 - margin && p.x <= x1 + margin && p.y >= (g.selTop ?? 0) - margin && p.y <= (g.selBottom ?? 0) + margin;
  }

  /** Boundary (0…n) under a client point, from its angle (circular) or x (linear). */
  private boundaryAt(clientX: number, clientY: number): number | null {
    const g = this.geom;
    const at = this.drawingPoint(clientX, clientY);
    if (!g || !at) return null;
    const { p } = at;
    if (g.circular) {
      let a = (Math.atan2(p.x, -p.y) * 180) / Math.PI - g.rotation;
      a = ((a % 360) + 360) % 360;
      return Math.round((a / 360) * g.n) % g.n;
    }
    const b = Math.round((p.x - (g.x0 ?? 0)) / (g.scale ?? 1));
    return Math.max(0, Math.min(g.n, b));
  }

  private installPointer() {
    const store = this.ctx.store;
    let anchor: number | null = null;
    let moved = false;
    let target: Focus | null = null;
    // On a circle: the boundary last under the pointer and the bases swept since the press.
    let last = 0;
    let swept = 0;
    let namePressed = -Infinity;
    // What the last press was on, as the double-click after it arrives on the whole map.
    let pressed: Focus | null = null;
    const rangeTo = (a: number, b: number): Range | null => {
      const g = this.geom;
      if (g && !g.circular) return a === b ? null : { start: Math.min(a, b), end: Math.max(a, b) - 1 };
      // The way the pointer went round, so dragging anticlockwise selects what it passed over.
      swept = sweep(swept, last, b, store.length);
      last = b;
      return sweptRange(a, swept, store.length);
    };
    this.svgHost.addEventListener("pointerdown", e => {
      const on = e.target as Element;
      pressed = null;
      // The rename field is a text field like any other.
      if (on.closest(".sv-map-name-edit, [data-cut-group]")) return;
      // Any other press finishes renaming, also one whose default the map prevents below.
      this.renaming?.input.blur();
      this.hoverRegion(null);
      // Control-click is a right-click on a Mac.
      if (e.button !== 0 || (e.ctrlKey && isMac)) return;
      // The name selects nothing; pressed twice, it is renamed. Timed here rather than
      // with dblclick, as the press below captures the pointer, moving the click elsewhere.
      if (on.closest(".sv-map-name")) {
        e.preventDefault();
        if (e.timeStamp - namePressed < DOUBLE_MS) {
          namePressed = -Infinity;
          this.startRename();
        } else namePressed = e.timeStamp;
        return;
      }
      const el = on.closest("[data-kind]");
      target = el ? hitOf(el) : null;
      if (target?.kind === "cutsite" && isPickClick(e)) {
        pickSite(this.ctx, target.id, "map");
        e.preventDefault();
        return;
      }
      pressed = target;
      // Empty space away from the sequence selects nothing, as on a drawing; it clears the
      // selection but leaves the cursor where it was.
      if (!target && !this.nearTrack(e.clientX, e.clientY)) {
        e.preventDefault();
        const sel = store.selection;
        if (sel.range || sel.ranges || sel.focus || sel.codons || sel.enzymes) store.select({ range: null, caret: sel.caret }, "map");
        return;
      }
      anchor = this.boundaryAt(e.clientX, e.clientY);
      last = anchor ?? 0;
      swept = 0;
      moved = false;
      this.svgHost.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    this.svgHost.addEventListener("pointermove", e => {
      if (anchor === null) {
        this.hoverRegion(e.buttons === 0 && e.pointerType !== "touch" ? e.target as Element : null);
        // The crosshair says where a press places the cursor.
        this.svgHost.classList.toggle("sv-map-near", this.nearTrack(e.clientX, e.clientY));
        return;
      }
      const b = this.boundaryAt(e.clientX, e.clientY);
      if (b === null) return;
      if (!moved && b === anchor) return;
      moved = true;
      const r = rangeTo(anchor, b);
      store.select(r ? { range: r, anchor, caret: b } : { range: null, caret: anchor }, "map");
    });
    const end = (e: PointerEvent) => {
      if (anchor === null) return;
      if (!moved) {
        if (target) this.selectAnnotation(target);
        else store.select({ range: null, caret: anchor }, "map");
      }
      anchor = null;
      try {
        this.svgHost.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
    };
    this.svgHost.addEventListener("pointerup", end);
    // A double-click on a CDS, one of its regions or an ORF opens Protein details, and on a
    // cut site Enzyme details, after its second click has selected it. The browser's own,
    // unlike the name's timed presses, so the two clicks must land together at the system's
    // speed, with nothing between them.
    this.svgHost.addEventListener("dblclick", e => {
      if (!pressed || e.shiftKey || e.metaKey || e.ctrlKey) return;
      if (pressed.kind === "cutsite") return openEnzymeDialog(this.ctx, enzymeOf(pressed.id));
      if (pressed.kind === "primer") return openPrimerDialog(this.ctx, { mode: "edit", primerId: pressed.id });
      const p = proteinAt(this.ctx, pressed);
      if (p) openProteinDialog(this.ctx, p.feature, p.of);
    });
    this.svgHost.addEventListener("pointercancel", e => {
      this.hoverRegion(null);
      end(e);
    });
    this.svgHost.addEventListener("pointerleave", () => {
      this.hoverRegion(null);
      this.svgHost.classList.remove("sv-map-near");
    });
    this.svgHost.addEventListener("contextmenu", e => {
      const on = e.target as Element;
      if (on.closest(".sv-map-name-edit, [data-cut-group]")) return;
      e.preventDefault();
      const el = on.closest("[data-kind]");
      const hit = el ? hitOf(el) : null;
      // The name, and empty space away from the sequence, are about the whole sequence.
      if (on.closest(".sv-map-name") || (!hit && !this.nearTrack(e.clientX, e.clientY))) {
        this.ctx.contextMenu({ kind: "sequence" }, { x: e.clientX, y: e.clientY }, true);
        return;
      }
      const t = menuTargetAt(this.ctx, hit, this.boundaryAt(e.clientX, e.clientY), f => this.selectAnnotation(f), "map");
      if (t) this.ctx.contextMenu(t, { x: e.clientX, y: e.clientY }, true);
    });
  }

  private selectAnnotation(f: Focus) {
    const d = this.ctx.store.data;
    let range: Range | null = null;
    if (f.kind === "feature") {
      const x = d.features.find(g => g.id === f.id) ?? null;
      const region = x && f.region !== undefined ? regionsOf(x)[f.region] : undefined;
      range = (x && region && regionRange(x, region, d.sequence.length)) ?? x;
    } else if (f.kind === "primer") range = d.primers.find(x => x.id === f.id) ?? null;
    else if (f.kind === "orf") range = orfs(d, this.ctx.options.orfOptions).find(x => x.id === f.id) ?? null;
    else {
      const c = cutSiteById(d, this.ctx.options, f.id);
      if (c) range = { start: c.start, end: c.end };
    }
    if (range) this.ctx.store.selectRange({ start: range.start, end: range.end }, f, "map");
  }
}
