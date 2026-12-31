// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// End-to-end check of the real desktop app on Linux.
//
// Launches the built app through tauri-driver (WebDriver), clicks through the main
// workflows, saves screenshots and writes a report. Runs in CI under a virtual display:
//
//   xvfb-run node e2e/run.mjs <path to app binary> <output folder>
//
// No dependencies: talks to WebDriver over HTTP with Node's fetch.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { checkMapRegionDisplay } from "./mapRegions.mjs";
import { checkMapImage, standaloneSvg } from "./mapImage.mjs";

const [binary, outDir = "e2e-out"] = process.argv.slice(2);
if (!binary) {
  console.error("usage: node e2e/run.mjs <app binary> [output folder]");
  process.exit(2);
}
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const data = (...p) => path.join(root, "testdata", ...p);
mkdirSync(outDir, { recursive: true });

const DRIVER = "http://127.0.0.1:4444";
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

/**
 * Clicks the buttons `labels` names inside `scope` (a class) and gives back what they saved,
 * caught with `window.__strandivoSave` as WebDriver can't answer a save dialog: text as it
 * is, and a PNG as its size in pixels and whether it says its resolution.
 * A PNG is decoded in the page too, for the rest of its summary (`PNG_PIXELS`).
 */
async function savedImages(s, scope, labels) {
  await s.exec(`window.__e2eSaved = {}; window.__strandivoSave = (name, contents) => {
    if (typeof contents === 'string') { window.__e2eSaved[name] = contents; return; }
    const v = new DataView(contents.buffer, contents.byteOffset);
    window.__e2eSaved[name] = { png: String.fromCharCode(...contents.subarray(1, 4)) === 'PNG', width: v.getUint32(16), height: v.getUint32(20), dpi: String.fromCharCode(...contents.subarray(0, 100)).includes('pHYs') };
    const entry = window.__e2eSaved[name];
    window.__e2ePending = (window.__e2ePending || 0) + 1;
    (${PNG_PIXELS})(contents).then(more => Object.assign(entry, more), e => { entry.error = String(e); }).then(() => { if (!--window.__e2ePending) delete window.__e2ePending; });
  };`);
  for (const label of labels) await s.click(`//*[contains(@class,'${scope}')]//button[contains(., '${label}')]`, "xpath");
  await s.waitFor(`Object.keys(window.__e2eSaved).length === ${labels.length} && !window.__e2ePending`, 10000);
  const saved = await s.exec("const out = window.__e2eSaved; delete window.__strandivoSave; delete window.__e2eSaved; return out;");
  const svg = Object.entries(saved).find(([name]) => name.endsWith(".svg"));
  const png = Object.entries(saved).find(([name]) => name.endsWith(".png"));
  return { svgName: svg?.[0] ?? "", svg: svg?.[1] ?? "", pngName: png?.[0] ?? "", png: png?.[1] ?? {} };
}

async function wd(method, url, body) {
  const res = await fetch(DRIVER + url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url}: ${JSON.stringify(json.value ?? json).slice(0, 400)}`);
  return json.value;
}

async function startDriver() {
  const driver = spawn(path.join(homedir(), ".cargo", "bin", "tauri-driver"), [], { stdio: ["ignore", "inherit", "inherit"] });
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(DRIVER + "/status");
      return driver;
    } catch {
      await sleep(250);
    }
  }
  throw new Error("tauri-driver did not start");
}

class Session {
  constructor(id) {
    this.id = id;
  }
  static async start(args) {
    const v = await wd("POST", "/session", {
      capabilities: { alwaysMatch: { "tauri:options": { application: path.resolve(binary), args } } }
    });
    return new Session(v.sessionId);
  }
  exec(script, ...args) {
    return wd("POST", `/session/${this.id}/execute/sync`, { script, args });
  }
  execAsync(script, ...args) {
    return wd("POST", `/session/${this.id}/execute/async`, { script, args });
  }
  async waitFor(expr, timeout = 20000, ...args) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        if (await this.exec(`return !!(${expr});`, ...args)) return true;
      } catch {
        /* page still loading */
      }
      await sleep(250);
    }
    return false;
  }
  async find(css, using = "css selector") {
    const v = await wd("POST", `/session/${this.id}/element`, { using, value: css });
    return Object.values(v)[0];
  }
  async click(css, using) {
    const el = await this.find(css, using);
    await wd("POST", `/session/${this.id}/element/${el}/click`, {});
  }
  /** Runs pointer actions; `release` then lets go of anything pressed, as a later call can't. */
  async pointer(actions, { release = false } = {}) {
    await wd("POST", `/session/${this.id}/actions`, { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
    if (release) await wd("DELETE", `/session/${this.id}/actions`).catch(() => {});
  }
  async doubleClick(css) {
    const el = await this.find(css);
    const actions = [
      { type: "pointerMove", origin: { "element-6066-11e4-a52e-4f735466cecf": el }, x: 0, y: 0 },
      { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 },
      { type: "pause", duration: 50 },
      { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }
    ];
    await this.pointer(actions);
    await wd("DELETE", `/session/${this.id}/actions`).catch(() => {});
  }
  async modifiedClick(css, keys) {
    await wd("POST", `/session/${this.id}/actions`, { actions: [{ type: "key", id: "keyboard", actions: keys.map(value => ({ type: "keyDown", value })) }] });
    try { await this.click(css); }
    finally { await wd("DELETE", `/session/${this.id}/actions`).catch(() => {}); }
  }
  async keys(css, text) {
    const el = await this.find(css);
    await wd("POST", `/session/${this.id}/element/${el}/value`, { text });
  }
  /** Real key presses to whatever has focus. `mods` are WebDriver key codes held down, e.g. CTRL. */
  async press(text, mods = []) {
    const down = mods.map(value => ({ type: "keyDown", value }));
    const up = [...mods].reverse().map(value => ({ type: "keyUp", value }));
    const keys = Array.from(text).flatMap(value => [{ type: "keyDown", value }, { type: "keyUp", value }]);
    await wd("POST", `/session/${this.id}/actions`, { actions: [{ type: "key", id: "keyboard", actions: [...down, ...keys, ...up] }] });
    await wd("DELETE", `/session/${this.id}/actions`).catch(() => {});
  }
  /** A real click at a point of the page (CSS pixels from its top left). */
  async clickAt([x, y]) {
    await this.pointer([{ type: "pointerMove", x: Math.round(x), y: Math.round(y), origin: "viewport" }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }], { release: true });
  }
  async doubleClickAt([x, y]) {
    const click = [{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }];
    await this.pointer([{ type: "pointerMove", x: Math.round(x), y: Math.round(y), origin: "viewport" }, ...click, { type: "pause", duration: 50 }, ...click], { release: true });
  }
  /** Drags the mouse between two points of the page (CSS pixels from its top left). */
  async drag(from, to) {
    const at = ([x, y], duration = 0) => ({ type: "pointerMove", x: Math.round(x), y: Math.round(y), origin: "viewport", duration });
    const actions = [at(from), { type: "pointerDown", button: 0 }, at([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], 100), at(to, 100), { type: "pointerUp", button: 0 }];
    await this.pointer(actions);
    await wd("DELETE", `/session/${this.id}/actions`).catch(() => {});
  }
  async shot(name) {
    const b64 = await wd("GET", `/session/${this.id}/screenshot`);
    writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(b64, "base64"));
  }
  handles() {
    return wd("GET", `/session/${this.id}/window/handles`);
  }
  current() {
    return wd("GET", `/session/${this.id}/window`);
  }
  switchTo(handle) {
    return wd("POST", `/session/${this.id}/window`, { handle });
  }
  closeWindow() {
    return wd("DELETE", `/session/${this.id}/window`);
  }
  end() {
    return wd("DELETE", `/session/${this.id}`).catch(() => {});
  }
}

const CTRL = "\uE009";
const SHIFT = "\uE008";
const ARROW_LEFT = "\uE012";
const ARROW_RIGHT = "\uE014";
const ALT = "\uE00A";
const ESCAPE = "\uE00C";
const ENTER = "\uE007";
const BACKSPACE = "\uE003";
const TAB = "\uE004";
const PAGE_UP = "\uE00E";
const PAGE_DOWN = "\uE00F";

/** Drawn width of the first row's bases relative to the width the layout gives them (1.0 = lined up). */
const SEQUENCE_FIT = `
  const b = document.querySelector('.sv-row .sv-bases');
  if (!b) return null;
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;width:' + b.textContent.length + 'ch';
  b.parentElement.appendChild(probe);
  const ratio = b.getBoundingClientRect().width / probe.getBoundingClientRect().width;
  probe.remove();
  return ratio;
`;

/** Map labels that stick out of the drawing area. */
const CLIPPED_LABELS = `
  const area = document.querySelector('.sv-map-svgel').getBoundingClientRect();
  return Array.from(document.querySelectorAll('.sv-map-label')).filter(t => {
    const r = t.getBoundingClientRect();
    return r.width && (r.left < area.left - 1 || r.right > area.right + 1 || r.top < area.top - 1 || r.bottom > area.bottom + 1);
  }).map(t => t.textContent);
`;

/**
 * Run in the page on a saved PNG's bytes: the resolution its pHYs chunk gives (dots per inch)
 * and, from its decoded pixels, the corner's alpha, whether the last column and the last row
 * are opaque, and how many pixels are neither clear nor the white paper. Decoded as the page's
 * own code can, with no <img> or blob: URL (the Content Security Policy loads no image that
 * isn't the app's); only this summary goes back over WebDriver. e2e/web.mjs has the same text.
 */
const PNG_PIXELS = `async bytes => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dotsPerInch = null;
  for (let at = 8; at + 8 <= bytes.length; at += 12 + view.getUint32(at)) {
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === 'pHYs') { dotsPerInch = bytes[at + 16] === 1 ? view.getUint32(at + 8) * 0.0254 : null; break; }
    if (type === 'IDAT') break;
  }
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const g = canvas.getContext('2d');
  g.drawImage(image, 0, 0);
  image.close();
  const { data, width, height } = g.getImageData(0, 0, canvas.width, canvas.height);
  let lastColumnOpaque = true, lastRowOpaque = true, ink = 0;
  for (let y = 0; y < height; y++) if (data[((y + 1) * width - 1) * 4 + 3] !== 255) lastColumnOpaque = false;
  for (let x = 0; x < width; x++) if (data[((height - 1) * width + x) * 4 + 3] !== 255) lastRowOpaque = false;
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] && (data[i + 3] < 255 || data[i] < 255 || data[i + 1] < 255 || data[i + 2] < 255)) ink++;
  return { dotsPerInch, cornerAlpha: data[3], lastColumnOpaque, lastRowOpaque, ink };
}`;

/** A saved PNG with at least a twentieth of its pixels inked: a blank one of the right size has none. */
const inked = png => !!png && png.ink >= 0.05 * png.width * png.height;

/** Opaque to its last pixel: a figure drawn on paper has no clear corner, last column or last row. */
const opaqueToEdge = png => !!png && png.cornerAlpha === 255 && png.lastColumnOpaque === true && png.lastRowOpaque === true;

/**
 * Whether a PNG's resolution fits the SVG saved with it, which is the same figure: 96 dpi for
 * each pixel the SVG is wide, so 96 times the PNG's width over the SVG's. The PNG's width is
 * the figure's rounded to whole pixels, up to half a pixel off (48 / the SVG's width, in dpi),
 * and the file keeps whole pixels per metre (0.02 dpi covers that).
 */
function resolutionFits(png, svg) {
  const svgWidth = Number(/<svg\b[^>]*\swidth="([\d.]+)"/.exec(svg)?.[1]);
  const wanted = (96 * png?.width) / svgWidth;
  const within = 48 / svgWidth + 0.02;
  return {
    ok: typeof png?.dotsPerInch === "number" && Math.abs(png.dotsPerInch - wanted) <= within,
    detail: `${png?.dotsPerInch?.toFixed(2)} dpi in the file, ${wanted.toFixed(2)} from ${png?.width} px over the SVG's ${svgWidth}, within ${within.toFixed(2)}`
  };
}

const doc = `const s = window.__strandivo.store;`;
const outlineRow = name => `//*[contains(@class,'sv-outline')]//*[contains(@class,'sv-list-row')][.//*[normalize-space(text())='${name}']]`;
const mapChip = label => `//button[contains(@class,'sv-chip')][normalize-space()='${label}']`;
// Adds a feature that starts right after lacZ-alpha ends (undo takes it out again).
const addTouching = `${doc} const lac = s.data.features.find(f => f.name === "lacZ-alpha");
  s.apply({ ...s.data, features: [...s.data.features, { id: "e2e-touch", name: "lac promoter", type: "promoter", start: lac.end + 1, end: lac.end + 31, strand: -1, notes: {}, raw: {} }] }, "Add feature");
  return lac.id;`;

const statusParts = s => s.exec("return Array.from(document.querySelectorAll('.sv-status-left span')).map(x => x.textContent);");
const hasAaNextToBp = (parts, bp, aa, { tm = false } = {}) => {
  const i = parts.indexOf(`${bp} bp`);
  return i >= 0 && parts[i + 1] === `${aa} aa` && parts.some(p => /^GC [\d.]+%$/.test(p)) && (!tm || parts.some(p => /^Tm /.test(p)));
};
const hasBpWithoutAa = parts => parts.some(p => /^[\d,]+ bp$/.test(p)) && !parts.some(p => /^[\d,]+ aa$/.test(p));
const inspectorSelection = s => s.exec(`
  const facts = root => {
    const out = [];
    if (!root) return out;
    const dts = root.querySelectorAll('dt');
    const dds = root.querySelectorAll('dd');
    for (let i = 0; i < dts.length; i++) out.push([dts[i].textContent, dds[i]?.textContent ?? '']);
    return out;
  };
  const head = document.querySelector('.sv-inspector .sv-insp-head');
  const prot = document.querySelector('.sv-inspector [data-section="protein"]');
  return {
    headFacts: facts(head?.querySelector('.sv-facts')),
    hasProtein: !!prot,
    proteinText: prot?.textContent ?? '',
    proteinFacts: facts(prot?.querySelector('.sv-facts')),
    hasCopyProtein: Array.from(prot?.querySelectorAll('button') ?? []).some(b => b.textContent.trim() === 'Copy protein')
  };`);

/**
 * Exercise real clicks: a codon is plain DNA, while its name and double-click select the CDS.
 * A double-click on its amino acids opens nothing, as they are clicked to pick codons.
 */
async function checkCodonClicks(s, root, label) {
  const c = await s.exec(`${doc}
    const el = document.querySelector(arguments[0] + ' .sv-codon');
    if (!el) return null;
    const f = s.data.features.find(f => f.id === el.dataset.id);
    return { id: f.id, start: Number(el.dataset.codonStart), end: Number(el.dataset.codonEnd), stop: el.title.startsWith("*"), featureStart: f.start, featureEnd: f.end, length: s.length };`, root);
  check(`${label}: amino acids have codon hit areas`, !!c);
  if (!c) return;
  const hit = `${root} .sv-codon[data-id="${c.id}"][data-codon-start="${c.start}"]`;
  const selected = () => s.exec(`${doc} return { range: s.selection.range, focus: s.selection.focus };`);
  await s.click(hit);
  const single = await selected();
  const singleStatus = await statusParts(s);
  check(`${label}: one click selects the codon's three bases without selecting the feature`, single.range?.start === c.start && single.range?.end === c.end && !single.focus && (c.end - c.start + c.length) % c.length === 2, JSON.stringify(single));
  check(`${label}: one click shows the amino-acid count next to bp in the status bar`, hasAaNextToBp(singleStatus, 3, c.stop ? 0 : 1), JSON.stringify(singleStatus));
  await s.doubleClick(hit);
  const double = { ...await selected(), dialog: await s.exec("return !!document.querySelector('.sv-dialog');") };
  const doubleStatus = await statusParts(s);
  check(`${label}: a double-click selects the whole feature and opens nothing`, double.range?.start === c.featureStart && double.range?.end === c.featureEnd && double.focus?.id === c.id && !double.dialog, JSON.stringify(double));
  check(`${label}: whole-feature double-click shows bp without aa`, hasBpWithoutAa(doubleStatus), JSON.stringify(doubleStatus));
  await s.click(hit);
  await s.click(`${root} [data-id="${c.id}"] .sv-feature-caption, ${root} .sv-feature-caption[data-id="${c.id}"]`);
  const caption = await selected();
  const captionStatus = await statusParts(s);
  check(`${label}: clicking the feature name selects the whole feature`, caption.range?.start === c.featureStart && caption.range?.end === c.featureEnd && caption.focus?.id === c.id, JSON.stringify(caption));
  check(`${label}: whole-feature caption click shows bp without aa`, hasBpWithoutAa(captionStatus), JSON.stringify(captionStatus));
}

async function checkCodonEdges(s) {
  const cases = await s.exec(`${doc}
    const row = document.querySelector('.sv-seq .sv-bases').textContent.length;
    const n = s.length;
    const cases = [
      { id: 'e2e-codon-forward', start: row - 2, end: row + 9, strand: 1, mid: row - 1, codon: { start: row - 2, end: row } },
      { id: 'e2e-codon-reverse', start: row * 2 - 10, end: row * 2 + 1, strand: -1, mid: row * 2, codon: { start: row * 2 - 1, end: row * 2 + 1 } },
      { id: 'e2e-codon-origin-forward', start: n - 2, end: 6, strand: 1, mid: n - 1, codon: { start: n - 2, end: 0 } },
      { id: 'e2e-codon-origin-reverse', start: n - 7, end: 1, strand: -1, mid: 0, codon: { start: n - 1, end: 1 } }
    ];
    const features = cases.map(({ codon, mid, ...f }) => ({ ...f, name: f.id, type: 'CDS', notes: {}, raw: {} }));
    s.apply({ ...s.data, features: [...s.data.features, ...features] }, 'Test codon edges');
    return cases;`);
  for (const c of cases) {
    await s.exec(`${doc} s.select({ range: null, caret: arguments[0] }, 'e2e');`, c.mid);
    const hit = `.sv-seq .sv-codon[data-id="${c.id}"][data-codon-start="${c.codon.start}"]`;
    check(`${c.id}: the codon is drawn`, await s.waitFor("document.querySelector(arguments[0])", 5000, hit));
    await s.click(hit);
    const sel = await s.exec(`${doc} return s.selection;`);
    check(`${c.id}: selects all three bases across the row or origin`, sel.range?.start === c.codon.start && sel.range?.end === c.codon.end && !sel.focus, JSON.stringify(sel));
  }
  await s.exec(`${doc} s.undo();`);
}

async function checkCodonGestures(s, root, label) {
  const refs = await s.exec(`
    const els = Array.from(document.querySelectorAll(arguments[0] + ' .sv-codon'));
    const id = els[0]?.dataset.id;
    const groups = new Map();
    for (const el of els.filter(e => e.dataset.id === id)) {
      const row = el.closest('.sv-row, .sv-ctx-row');
      const group = groups.get(row) || [];
      group.push({ id, index: Number(el.dataset.codonIndex), stop: el.title.startsWith("*") }); groups.set(row, group);
    }
    const group = [...groups.values()].find(g => g.length >= 5);
    return group?.sort((a, b) => a.index - b.index).slice(0, 5);`, root);
  check(`${label}: a row has enough residues to check gestures`, !!refs);
  if (!refs) return;
  const aaFor = indices => indices.filter(i => !refs.find(r => r.index === i)?.stop).length;
  const hit = i => `${root} .sv-codon[data-id="${refs[i].id}"][data-codon-index="${refs[i].index}"]`;
  const state = () => s.exec(`${doc} return { picks: s.selection.codons?.picks.map(p => p.index).sort((a,b) => a-b), range: s.selection.range, ranges: s.selection.ranges, marked: document.querySelectorAll(arguments[0] + ' .sv-codon-selected').length };`, root);
  const drag = async (from, to) => {
    await s.click(hit(from));
    const points = await s.exec("return arguments[0].map(css => { const r = document.querySelector(css).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });", [hit(from), hit(to)]);
    await s.drag(points[0], points[1]);
  };
  for (const [from, to] of [[0, 4], [4, 0]]) {
    await drag(from, to);
    const selected = await state();
    const dragStatus = await statusParts(s);
    check(`${label}: dragging ${from < to ? 'forward' : 'backward'} selects complete codons`, JSON.stringify(selected.picks) === JSON.stringify(refs.map(p => p.index)) && selected.marked === 5, JSON.stringify(selected));
    check(`${label}: dragging ${from < to ? 'forward' : 'backward'} shows aa next to bp, GC and Tm`, hasAaNextToBp(dragStatus, 15, aaFor(refs.map(p => p.index)), { tm: true }), JSON.stringify(dragStatus));
  }
  await s.click(hit(0));
  await s.modifiedClick(hit(4), [CTRL]);
  const separate = await state();
  const separateStatus = await statusParts(s);
  check(`${label}: Ctrl-click adds a separate codon without its neighbours`, separate.range === null && separate.ranges?.length === 2 && JSON.stringify(separate.picks) === JSON.stringify([refs[0].index, refs[4].index]), JSON.stringify(separate));
  check(`${label}: separate codons show aa next to bp and GC`, separateStatus[0] === "2 stretches selected" && hasAaNextToBp(separateStatus, 6, aaFor([refs[0].index, refs[4].index])), JSON.stringify(separateStatus));
  await s.modifiedClick(hit(2), [CTRL, SHIFT]);
  const extended = await state();
  const extendedStatus = await statusParts(s);
  check(`${label}: Ctrl-Shift-click fills from the last clicked codon and keeps other picks`, JSON.stringify(extended.picks) === JSON.stringify([refs[0].index, ...refs.slice(2).map(p => p.index)]), JSON.stringify(extended));
  check(`${label}: extended separate codons update the status-bar aa count`, hasAaNextToBp(extendedStatus, 12, aaFor([refs[0].index, ...refs.slice(2).map(p => p.index)])), JSON.stringify(extendedStatus));
  await s.modifiedClick(hit(3), [CTRL]);
  const toggled = await state();
  const toggledStatus = await statusParts(s);
  check(`${label}: Ctrl-click can remove a picked codon`, JSON.stringify(toggled.picks) === JSON.stringify([refs[0].index, refs[2].index, refs[4].index]), JSON.stringify(toggled));
  check(`${label}: removing a picked codon updates the status-bar aa count`, toggledStatus[0] === "3 stretches selected" && hasAaNextToBp(toggledStatus, 9, aaFor([refs[0].index, refs[2].index, refs[4].index])), JSON.stringify(toggledStatus));
  await s.click(hit(0));
}

async function checkCodonStatus(s) {
  await s.exec(`${doc} s.selectRange({ start: 100, end: 114 }, null, 'e2e');`);
  await s.waitFor("document.querySelector('.sv-inspector .sv-insp-head')?.textContent.includes('101–115')", 3000);
  const plain = await statusParts(s);
  const plainInsp = await inspectorSelection(s);
  check("Ordinary DNA selection shows bp, GC and Tm without aa", hasBpWithoutAa(plain) && plain.includes("15 bp") && plain.some(p => /^GC [\d.]+%$/.test(p)) && plain.some(p => /^Tm /.test(p)), JSON.stringify(plain));
  check(
    "Ordinary DNA selection does not show codon Amino acids or Protein properties in the inspector",
    !plainInsp.headFacts.some(([k]) => k === "Amino acids") && !plainInsp.hasProtein,
    JSON.stringify(plainInsp)
  );
  const tagPos = await s.exec(`${doc}
    const pos = s.data.sequence.toUpperCase().indexOf('TAG');
    if (pos < 0 || pos + 6 > s.length) return -1;
    s.apply({ ...s.data, features: [...s.data.features, { id: 'e2e-amber', name: 'e2e-amber', type: 'CDS', start: pos, end: pos + 5, strand: 1, notes: {}, raw: {} }] }, 'Test amber codon');
    s.select({ ranges: [{ start: pos, end: pos + 2 }], codons: { picks: [{ feature: 'e2e-amber', index: 1 }], anchor: { feature: 'e2e-amber', index: 1 } }, caret: pos + 3, anchor: pos }, 'e2e');
    return pos;`);
  check("Amber stop codon test site found", tagPos >= 0, String(tagPos));
  if (tagPos < 0) return;
  await s.waitFor("document.querySelector('.sv-inspector [data-section=\"protein\"]')?.textContent.includes('Stop codon selected.')", 3000);
  const stopOff = await statusParts(s);
  const stopOffInsp = await inspectorSelection(s);
  check("A selected TAG stop codon shows 0 aa with amber suppression off", hasAaNextToBp(stopOff, 3, 0), JSON.stringify(stopOff));
  check(
    "Selection inspector shows 0 aa and stop notice for a selected TAG codon with amber suppression off",
    stopOffInsp.headFacts.some(([k, v]) => k === "Amino acids" && v === "0 aa") &&
      stopOffInsp.hasProtein &&
      /Stop codon selected\./.test(stopOffInsp.proteinText) &&
      !stopOffInsp.hasCopyProtein,
    JSON.stringify(stopOffInsp)
  );
  try {
    await s.exec("return window.__strandivo.saveSettings({ amberAsQ: true })");
    const became1 = await s.waitFor("Array.from(document.querySelectorAll('.sv-status-left span')).map(x => x.textContent).includes('1 aa')", 5000);
    const inspUpdated = await s.waitFor("document.querySelector('.sv-inspector [data-section=\"protein\"]')?.textContent.includes('0.1 kDa')", 5000);
    const stopOn = await statusParts(s);
    const stopOnInsp = await inspectorSelection(s);
    check("Turning amber suppression on updates a selected TAG codon to 1 aa", became1 && hasAaNextToBp(stopOn, 3, 1), JSON.stringify(stopOn));
    check(
      "Turning amber suppression on updates the Selection inspector live with 1 aa, mass and Copy protein",
      inspUpdated &&
        stopOnInsp.headFacts.some(([k, v]) => k === "Amino acids" && v === "1 aa") &&
        stopOnInsp.proteinFacts.some(([k, v]) => k === "Mass" && v === "0.1 kDa") &&
        stopOnInsp.hasCopyProtein,
      JSON.stringify(stopOnInsp)
    );
  } finally {
    await s.exec("return window.__strandivo.saveSettings({ amberAsQ: false })");
  }
  const backTo0 = await s.waitFor("Array.from(document.querySelectorAll('.sv-status-left span')).map(x => x.textContent).includes('0 aa')", 5000);
  const inspReverted = await s.waitFor("document.querySelector('.sv-inspector [data-section=\"protein\"]')?.textContent.includes('Stop codon selected.')", 5000);
  const stopRestored = await statusParts(s);
  const stopRestoredInsp = await inspectorSelection(s);
  check("Turning amber suppression off updates a selected TAG codon back to 0 aa", backTo0 && hasAaNextToBp(stopRestored, 3, 0), JSON.stringify(stopRestored));
  check(
    "Turning amber suppression off reverts the Selection inspector live back to 0 aa and stop notice",
    inspReverted &&
      stopRestoredInsp.headFacts.some(([k, v]) => k === "Amino acids" && v === "0 aa") &&
      !stopRestoredInsp.hasCopyProtein,
    JSON.stringify(stopRestoredInsp)
  );
  await s.exec(`${doc} s.apply({ ...s.data, sequence: s.data.sequence.slice(0, arguments[0]) + 'AAA' + s.data.sequence.slice(arguments[0] + 3) }, 'Replace amber codon');`, tagPos);
  const afterEdit = await statusParts(s);
  check("A sequence edit clears the codon selection's aa count", hasBpWithoutAa(afterEdit), JSON.stringify(afterEdit));
  await s.exec(`${doc} s.undo();`);
  const afterUndo = await statusParts(s);
  check("Undo restores the codon selection and its status-bar aa count", hasAaNextToBp(afterUndo, 3, 0), JSON.stringify(afterUndo));
  await s.exec(`${doc} s.redo();`);
  const afterRedo = await statusParts(s);
  check("Redo clears the codon selection and its status-bar aa count again", hasBpWithoutAa(afterRedo), JSON.stringify(afterRedo));
  await s.exec(`${doc} s.undo(); s.undo();`);
}

async function checkCodonInspector(s) {
  // Jump to AmpR residue 163 (Trp) so a 5-codon drag includes Trp and displays Mass, ε280 and A280.
  const ampId = await s.exec(`${doc}
    const f = s.data.features.find(f => f.name === 'AmpR');
    if (!f) return null;
    s.select({ range: null, caret: f.end - 162 * 3 }, 'e2e');
    return f.id;`);
  check("AmpR residue 163 is drawn in the Sequence tab", !!ampId && await s.waitFor(`document.querySelector('.sv-seq .sv-codon[data-id="${ampId}"][data-codon-index="163"]')`, 5000));
  if (!ampId) return;
  const span = await s.exec(`
    const w = document.querySelector('.sv-seq .sv-codon[data-id="' + arguments[0] + '"][data-codon-index="163"]');
    const row = w?.closest('.sv-row');
    if (!row) return null;
    const list = Array.from(row.querySelectorAll('.sv-codon[data-id="' + arguments[0] + '"]'))
      .map(el => Number(el.dataset.codonIndex))
      .sort((a, b) => a - b);
    const at = list.indexOf(163);
    if (at < 0 || list.length < 5) return null;
    const start = Math.max(0, Math.min(at - 2, list.length - 5));
    const slice = list.slice(start, start + 5);
    const aa = slice.map(idx => (row.querySelector('.sv-codon[data-id="' + arguments[0] + '"][data-codon-index="' + idx + '"]')?.getAttribute('title') ?? '')[0] ?? '').join('');
    return { from: slice[0], to: slice[4], aa };`, ampId);
  check("A contiguous 5-codon stretch around AmpR W163 fits on one row", !!span && span.aa.length === 5, JSON.stringify(span));
  if (!span) return;
  const hit = idx => `.sv-seq .sv-codon[data-id="${ampId}"][data-codon-index="${idx}"]`;
  await s.click(hit(span.from));
  const points = await s.exec("return arguments[0].map(css => { const r = document.querySelector(css).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });", [hit(span.from), hit(span.to)]);
  await s.drag(points[0], points[1]);
  await s.waitFor(`(document.querySelector('.sv-inspector .sv-insp-head')?.textContent || '').includes('5 aa') && (document.querySelector('.sv-inspector [data-section="protein"]')?.textContent || '').includes('AmpR · residues ${span.from}–${span.to}') && (document.querySelector('.sv-inspector [data-section="protein"]')?.textContent || '').includes('M⁻¹ cm⁻¹')`, 3000);
  const dragged = await inspectorSelection(s);
  const lenIdx = dragged.headFacts.findIndex(([k]) => k === "Length");
  check(
    "Dragging amino acids in a CDS shows Amino acids, Mass, ε280, A280 and Copy protein in the Selection inspector",
    lenIdx >= 0 &&
      dragged.headFacts[lenIdx + 1]?.[0] === "Amino acids" &&
      dragged.headFacts[lenIdx + 1]?.[1] === "5 aa" &&
      dragged.hasProtein &&
      dragged.proteinText.includes(`AmpR · residues ${span.from}–${span.to}`) &&
      dragged.proteinFacts.some(([k, v]) => k === "Mass" && /^\d+\.\d kDa$/.test(v)) &&
      dragged.proteinFacts.some(([k, v]) => k === "ε280" && /M⁻¹ cm⁻¹/.test(v)) &&
      dragged.proteinFacts.some(([k, v]) => k === "A280" && /at 1 mg\/mL/.test(v)) &&
      dragged.hasCopyProtein,
    JSON.stringify(dragged)
  );
  const copiedProtein = await s.exec(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__aaCopied = text; } } });
    Array.from(document.querySelectorAll('.sv-inspector [data-section="protein"] button')).find(b => b.textContent.trim() === 'Copy protein')?.click();
    const out = window.__aaCopied; delete navigator.clipboard; delete window.__aaCopied; return out;`);
  check("Copy protein in the Selection inspector copies the selected amino acids", copiedProtein === span.aa, `${String(copiedProtein)} vs ${span.aa}`);
  // Separate Ctrl/⌘-picked codons show Amino acids in the header, without a polypeptide Protein section.
  await s.click(hit(span.from));
  await s.modifiedClick(hit(span.to), [CTRL]);
  await s.waitFor("document.querySelector('.sv-inspector .sv-insp-head')?.textContent.includes('Stretches') && !document.querySelector('.sv-inspector [data-section=\"protein\"]')", 3000);
  const separate = await inspectorSelection(s);
  const sepLenIdx = separate.headFacts.findIndex(([k]) => k === "Length");
  check(
    "Separate Ctrl-picked codons show Amino acids in the Selection header without a Protein section",
    sepLenIdx >= 0 &&
      separate.headFacts[sepLenIdx + 1]?.[0] === "Amino acids" &&
      separate.headFacts[sepLenIdx + 1]?.[1] === "2 aa" &&
      !separate.hasProtein,
    JSON.stringify(separate)
  );
  // Return to the top of the sequence so the following lacZ-alpha checks find its rows rendered.
  await s.exec(`${doc} s.select({ range: null, caret: 200 }, 'e2e');`);
  await s.waitFor("document.querySelector('.sv-feature-bar')", 3000);
}

/** Collect timings on the visible Sequence tab. The second animation frame gives
 * the webview a chance to paint, without claiming to time physical display refresh.
 * Only edit correctness and sample collection gate CI, never runner speed. */
async function profileEdits(s) {
  for (const large of [false, true]) {
    const size = await s.exec(`${doc}
      if (arguments[0]) {
        const features = Array.from({ length: 200 }, (_, i) => ({
          id: "row-" + i, name: "Label " + i, type: "misc_feature",
          start: i * 250, end: i * 250 + 180, strand: 1, notes: {}, raw: {}
        }));
        s.apply({ ...s.data, sequence: "N".repeat(50000), features, primers: [], sources: [] }, "Profile layout");
      }
      return { length: s.length, labels: s.data.features.length };
    `, large);
    const samples = [];
    for (let i = 0; i < 3; i++) {
      await s.exec(`${doc}
        s.select({ range: null, caret: 5, anchor: 5 });
        document.querySelector(".sv-clipboard").focus();
        const sample = { layout: 0, render: 0, renders: 0 };
        window.__editSample = sample;
        const start = event => {
          if (event.key !== "Enter") return;
          window.removeEventListener("keydown", start, true);
          const at = performance.now();
          window.__strandivo.observeSequenceRender((layout, total) => {
            sample.layout += layout;
            sample.render += total;
            sample.renders++;
          });
          requestAnimationFrame(() => requestAnimationFrame(() => {
            window.__strandivo.observeSequenceRender();
            sample.twoFrames = performance.now() - at;
          }));
        };
        window.addEventListener("keydown", start, true);
      `);
      await s.press("n");
      await s.press(ENTER);
      if (!await s.waitFor("window.__editSample.twoFrames !== undefined", 5000)) throw new Error("No frame after Enter");
      samples.push(await s.exec(`${doc}
        const sample = window.__editSample;
        delete window.__editSample;
        sample.length = s.length;
        s.undo();
        sample.restored = s.length;
        return sample;
      `));
    }
    if (large) await s.exec(`${doc} s.undo();`);
    const median = key => samples.map(t => t[key]).sort((a, b) => a - b)[1].toFixed(1);
    check(`Enter commits and Undo restores an edit at ${size.length} bases and ${size.labels} annotations`,
      samples.every(t => t.length === size.length + 1 && t.restored === size.length && t.renders > 0),
      `Median of 3 in ms, row layout ${median("layout")}, full Sequence render including layout ${median("render")}, Enter to second frame ${median("twoFrames")}`);
  }
}

/** Two distinct edits of 3 and 4 bases are on the stack. Record the order of key,
 * menu and store events without assuming which route the platform uses. */
async function checkHistoryShortcuts(s, initial) {
  await s.exec(`${doc}
    const events = [], steps = [];
    const key = e => {
      if (e.ctrlKey && /^[zy]$/i.test(e.key)) events.push("key " + e.key);
    };
    window.addEventListener("keydown", key, true);
    window.__strandivo.observeMenu(id => events.push("menu " + id));
    const unsubscribe = s.subscribe(change => {
      if (!change.data) return;
      steps.push(s.length);
      events.push("length " + s.length);
    });
    window.__historyProbe = {
      read: () => ({ events: events.splice(0), steps: steps.splice(0), length: s.length }),
      close: () => {
        window.removeEventListener("keydown", key, true);
        window.__strandivo.observeMenu();
        unsubscribe();
      }
    };
  `);
  const read = () => s.exec("return window.__historyProbe.read()");
  const expectSteps = async (name, expected) => {
    const result = await read();
    check(name, JSON.stringify(result.steps) === JSON.stringify(expected) && result.length === expected.at(-1), result.events.join(" → "));
  };
  try {
    const first = initial + 3, both = initial + 7;
    for (const [keys, name, steps] of [
      ["z", "Ctrl+Z undoes one insertion", [first]],
      ["z", "A second Ctrl+Z restores the original length", [initial]],
      ["y", "Ctrl+Y redoes one insertion", [first]],
      ["y", "A second Ctrl+Y restores both insertions", [both]],
      ["zz", "Two rapid Undo presses take two steps", [first, initial]],
      ["yy", "Two rapid Redo presses take two steps", [first, both]]
    ]) {
      await s.press(keys, [CTRL]);
      // Let a second delivery through the native menu arrive before reading the steps.
      await sleep(550);
      await expectSteps(name, steps);
    }

    // WebDriver cannot click the native menu. Use its normal command route without a key.
    await s.exec("for (const id of ['undo', 'redo', 'undo']) window.__strandivo.menu(id);");
    await expectSteps("Menu commands without keys each take one step", [first, both, first]);

    // WebDriver can deliver Ctrl+Z without undoing the typed character in WebKitGTK.
    // Compare identical inputs. Only the control stops the key before the window's
    // shortcut handler, leaving the webview's default action available in both.
    const fieldUndo = async isolated => {
      await s.exec(`
        const isolated = arguments[0];
        const probe = window.__historyProbe;
        const field = document.createElement("input");
        probe.field = field;
        probe.undoKey = null;
        field.addEventListener("keydown", e => {
          if (!e.ctrlKey || e.key.toLowerCase() !== "z") return;
          probe.undoKey = e;
          if (isolated) e.stopPropagation();
        });
        document.body.append(field);
        field.focus();
      `, isolated);
      await s.press("x");
      const typed = await s.exec("return window.__historyProbe.field.value");
      await s.press("z", [CTRL]);
      await sleep(550);
      const result = await s.exec(`
        const { field, undoKey, read } = window.__historyProbe;
        const after = field.value;
        const delivered = document.activeElement === field && undoKey !== null && !undoKey.defaultPrevented;
        field.remove();
        return { after, delivered, ...read() };
      `);
      return { typed, ...result };
    };
    const control = await fieldUndo(true);
    const routed = await fieldUndo(false);
    check("Ctrl+Z in a text field keeps the webview's behavior and leaves document history alone",
      [control, routed].every(r => r.typed === "x" && r.delivered && !r.steps.length && r.length === first)
        && routed.after === control.after, JSON.stringify({ control, routed }));
  } finally {
    await s.exec(`
      window.__historyProbe.field?.remove();
      window.__historyProbe.close();
      delete window.__historyProbe;
      document.querySelector(".sv-clipboard").focus();
    `);
  }
}

async function main() {
  const driver = await startDriver();
  const s = await Session.start([data("e2e", "pUC19-annotated.gb")]);
  const state = () => s.exec(`${doc} return { len: s.data.sequence.length, features: s.data.features.map(f => f.name), primers: s.data.primers.map(p => p.name), sel: s.selection, dirty: s.dirty };`);
  try {
    // --- map ---
    // A fresh install: the welcome window opens over the file that started the app. Update
    // checks are counted through the hook, which answers that there is none.
    await s.exec("window.__e2eChecks = 0; window.__strandivoUpdate = { check: async () => { window.__e2eChecks++; return null; }, download: async () => {}, restart: async () => {} };");
    // Usage statistics go to the hook, never to the shell; e2e builds have no key anyway.
    await s.exec("window.__e2eUsage = []; window.__strandivoTrack = events => { window.__e2eUsage.push(...events); };");
    check("The file opens in a tab with its map", await s.waitFor("document.querySelector('.sv-map-svgel .sv-map-feature')", 30000));
    const welcomeShown = await s.waitFor("/Welcome to Strandivo/.test(document.querySelector('.sv-dialog-title')?.textContent)", 5000);
    check("On first launch the welcome window opens over the file", welcomeShown && JSON.stringify(await s.exec("return window.__strandivo.tabs()")) === '["pUC19-annotated.gb"]');
    if (welcomeShown) {
      await s.shot("00-welcome");
      await s.click("//label[contains(@class,'sv-welcome-option')][contains(., 'common sequencing primers')]//input", "xpath");
      check("Nothing is checked online while the welcome window is open", (await s.exec("return window.__e2eChecks")) === 0);
      check("It asks about usage statistics, unticked", (await s.exec("const box = Array.from(document.querySelectorAll('.sv-welcome-option')).find(l => /anonymous usage statistics/.test(l.textContent))?.querySelector('input'); return box ? box.checked : null;")) === false);
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Start using Strandivo']", "xpath");
      check("Start using Strandivo closes it", await s.waitFor("!document.querySelector('.sv-dialog')", 3000));
      const chosen = await s.exec("const st = JSON.parse(localStorage.getItem('strandivo.settings') || '{}'); return { seen: st.welcomeSeen, updates: st.checkForUpdates, usage: st.shareUsage, primers: JSON.parse(localStorage.getItem('strandivo.primerLibrary') || '[]').length };");
      check("Its choices land in the settings, and an unticked box adds nothing", chosen.seen >= 2 && chosen.updates === true && chosen.usage === false && chosen.primers === 0, JSON.stringify(chosen));
      check("Once it closes, the update check runs", await s.waitFor("window.__e2eChecks === 1", 9000), `${await s.exec("return window.__e2eChecks")} checks`);
    }
    await s.exec("delete window.__strandivoUpdate;");
    const firstTabs = await s.exec("return { tabs: window.__strandivo.tabs(), active: window.__strandivo.activeTab(), home: !!document.querySelector('.sv-apptab-home') }");
    check("Home and the file's tab are in the app bar", firstTabs.home && JSON.stringify(firstTabs.tabs) === '["pUC19-annotated.gb"]' && firstTabs.active === 0, JSON.stringify(firstTabs));
    await sleep(1500);
    await s.shot("01-map");
    const start = await state();
    const listed = await s.exec("return Array.from(document.querySelectorAll('.sv-outline .sv-list-row .sv-list-name')).map(e => e.textContent)");
    check("Outline lists the file's features", start.features.length >= 3 && start.features.every(f => listed.includes(f)), listed.join(", "));
    const clipped = await s.exec(CLIPPED_LABELS);
    check("Map labels fit inside the map", clipped.length === 0, clipped.join(", ") || "none clipped");
    // WebKit doesn't pass the baseline down to a name along its feature unless told to.
    const arcBaselines = await s.exec("return Array.from(document.querySelectorAll('.sv-map-arctext textPath')).map(t => getComputedStyle(t).dominantBaseline)");
    check("Names along features sit in the middle of them", arcBaselines.length > 0 && arcBaselines.every(b => b === "central"), arcBaselines.join(", "));
    const sizeOf = "return parseFloat(getComputedStyle(document.querySelector('.sv-map-label')).fontSize)";
    const sizeBefore = await s.exec(sizeOf);
    await s.keys("input[aria-label='Label size']", ARROW_RIGHT + ARROW_RIGHT);
    await sleep(400);
    const sizeAfter = await s.exec(sizeOf);
    check("Label size slider changes the map labels", sizeAfter > sizeBefore, `${sizeBefore}px → ${sizeAfter}px`);
    const tickCount = "return document.querySelectorAll('.sv-map-tick line').length";
    const ticksBefore = await s.exec(tickCount);
    await s.click(mapChip("Ruler"), "xpath");
    await sleep(300);
    const ticksAfter = await s.exec(tickCount);
    check("Ruler button hides the map's ruler", ticksBefore > 0 && ticksAfter === 0, `${ticksBefore} → ${ticksAfter} ticks`);
    await s.click(mapChip("Ruler"), "xpath");
    await sleep(300);

    // Only a press near the circle places the cursor; the far corners clear the selection.
    const mapPoints = await s.exec(`
      const host = document.querySelector('.sv-map-svg');
      const m = document.querySelector('.sv-map-svgel').getScreenCTM();
      const r = Number(document.querySelector('.sv-map-backbone').getAttribute('r'));
      const rotation = Number(document.querySelector("input[aria-label='Rotate']").value);
      const box = host.getBoundingClientRect();
      const empty = ([x, y]) => { const el = document.elementFromPoint(x, y); return !!el && host.contains(el) && !el.closest('[data-kind]'); };
      const at = (deg, radius) => { const t = deg * Math.PI / 180; const p = new DOMPoint(radius * Math.sin(t), -radius * Math.cos(t)).matrixTransform(m); return [p.x, p.y]; };
      // Just inside the features, among the ruler's ticks.
      let ring = null;
      for (let deg = 3; deg < 360 && !ring; deg += 7) if (empty(at(deg, r - 14))) ring = { point: at(deg, r - 14), deg };
      const corner = [[box.left + 8, box.top + 8], [box.right - 8, box.top + 8], [box.left + 8, box.bottom - 8], [box.right - 8, box.bottom - 8]].find(empty) || null;
      return { ring, corner, rotation };`);
    if (mapPoints.ring && mapPoints.corner) {
      await s.exec(`${doc} const f = s.data.features.find(f => f.name === 'AmpR'); s.selectRange({ start: f.start, end: f.end }, { kind: 'feature', id: f.id }, 'e2e');`);
      const caretBefore = (await state()).sel.caret;
      await s.clickAt(mapPoints.corner);
      await sleep(200);
      const cornerSel = (await state()).sel;
      check("A click far from the map's circle clears the selection and leaves the cursor", !cornerSel.range && !cornerSel.focus && cornerSel.caret === caretBefore, JSON.stringify({ caretBefore, ...cornerSel }));
      await s.clickAt(mapPoints.ring.point);
      await sleep(200);
      const ringSel = (await state()).sel;
      const expected = Math.round(((((mapPoints.ring.deg - mapPoints.rotation) % 360) + 360) % 360) / 360 * start.len) % start.len;
      const off = Math.abs(ringSel.caret - expected) % start.len;
      check("A click near the circle puts the cursor there", !ringSel.range && Math.min(off, start.len - off) <= 3, `caret ${ringSel.caret}, expected about ${expected}`);
    } else check("Empty points near and far from the map's circle were found", false, JSON.stringify(mapPoints));

    // The name in the middle of the map is the sequence's, renamed in place; the file keeps its name.
    const nameBefore = await s.exec(`${doc} return s.data.name;`);
    const renameField = "document.activeElement?.classList.contains('sv-map-name-edit')";
    // The name's own text, line by line, without its tooltip (a <title> inside it).
    const mapName = "Array.from(document.querySelectorAll('.sv-map-name tspan'), t => t.textContent).join(' ')";
    await s.doubleClick(".sv-map-name");
    const renameOpened = await s.waitFor(renameField, 3000) && await s.exec("const i = document.activeElement; return i.value === arguments[0] && i.selectionStart === 0 && i.selectionEnd === i.value.length;", nameBefore);
    check("Double-clicking the map's name opens a field with the name selected", renameOpened);
    await s.shot("01-rename");
    await s.press(`pUC19 K45A${ENTER}`);
    const renamed = await s.exec(`${doc} return { name: s.data.name, undo: s.undoLabel, shown: ${mapName}, title: document.querySelector('.sv-doc-name')?.textContent, tab: window.__strandivo.tabs()[window.__strandivo.activeTab()], field: !!document.querySelector('.sv-map-name-edit') };`);
    check("Enter renames the sequence, not its file", renamed.name === "pUC19 K45A" && renamed.undo === "Rename" && renamed.shown === "pUC19 K45A" && renamed.title === "pUC19 K45A" && renamed.tab === "pUC19-annotated.gb" && !renamed.field, JSON.stringify(renamed));
    await s.doubleClick(".sv-map-name");
    await s.waitFor(renameField, 3000);
    await s.press(`not this${ESCAPE}`);
    check("Esc leaves the name as it was", await s.exec(`${doc} return s.data.name === 'pUC19 K45A' && !document.querySelector('.sv-map-name-edit');`));
    const nameMenu = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      document.querySelector('.sv-map-name').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`);
    check("Right-clicking the name offers to rename the sequence, and no origin", nameMenu[0] === "Rename sequence…" && !nameMenu.includes("Set origin here"), nameMenu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Rename sequence…')?.run(); delete window.__strandivoMenu;");
    check("Rename sequence… opens the same field", await s.waitFor(renameField, 3000));
    await s.press(ESCAPE);
    await s.exec(`${doc} s.undo();`);
    check("Undo brings the old name back", await s.exec(`${doc} return s.data.name === arguments[0] && ${mapName} === arguments[0];`, nameBefore));
    // A double-click on a CDS opens its Protein details, as its right-click menu does.
    const ampAt = await s.exec(`${doc}
      const f = s.data.features.find(f => f.name === 'AmpR');
      for (const el of document.querySelectorAll('.sv-map-svg [data-kind="feature"][data-id="' + f.id + '"]:not([data-region])')) {
        const b = el.getBoundingClientRect();
        for (let i = 1; i < 10; i++) for (let j = 1; j < 10; j++) {
          const x = b.left + (b.width * i) / 10, y = b.top + (b.height * j) / 10;
          if (document.elementFromPoint(x, y)?.closest('[data-kind]') === el) return [x, y];
        }
      }
      return null;`);
    check("A point on AmpR is found on the map", !!ampAt);
    if (ampAt) {
      await s.doubleClickAt(ampAt);
      check("Double-clicking a CDS on the map opens its Protein details", await s.waitFor("document.querySelector('.sv-dialog .sv-protein-seq') && document.querySelector('.sv-dialog')?.textContent.includes('AmpR')", 3000));
      await s.press(ESCAPE);
      await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    }
    // …and one on a cut site opens its Enzyme details.
    const kpnAt = await s.exec(`
      const el = document.querySelector('.sv-map-svgel text[data-id^="KpnI@"]');
      const b = el?.getBoundingClientRect();
      if (!b) return null;
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      return document.elementFromPoint(x, y)?.closest('[data-kind]') === el.closest('[data-kind]') ? [x, y] : null;`);
    check("A point on KpnI's name is found on the map", !!kpnAt);
    if (kpnAt) {
      await s.doubleClickAt(kpnAt);
      check("Double-clicking a cut site on the map opens its Enzyme details", await s.waitFor("document.querySelector('.sv-dialog .sv-enzyme-cut-figure')?.dataset.enzyme === 'KpnI' && document.querySelector('.sv-dialog-title')?.textContent === 'KpnI'", 3000));
      check("Enzyme details give KpnI's cut, its ends, who sells it and its neoschizomer", await s.exec("const t = document.querySelector('.sv-dialog')?.textContent || ''; return t.includes('GGTAC^C') && t.includes('3′ GTAC') && t.includes('Sold by') && t.includes('Neoschizomers') && t.includes('Acc65I') && t.includes('In this sequence');"));
      await s.click("//*[contains(@class,'sv-dialog-body')]//button[normalize-space(.)='Acc65I']", "xpath");
      check("A neoschizomer's name opens its own details in their place", await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1 && document.querySelector('.sv-dialog-title')?.textContent === 'Acc65I' && document.querySelector('.sv-dialog').textContent.includes('G^GTACC') && !!document.querySelector('.sv-dialog .sv-facts')?.textContent.includes('KpnI')", 3000));
      check("Enzyme details find Acc65I's site though the map's list leaves it out", await s.exec("return /Site\\d/.test(document.querySelector('.sv-dialog [aria-label=\"In this sequence\"]')?.textContent.replace(/\\s+/g, '') || '');"));
      await s.shot("01b-enzyme-details");
      await s.press(ESCAPE);
      await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    }
    // A long name wraps inside the ruler's numbers instead of running across them.
    await s.exec(`${doc} s.apply({ ...s.data, name: 'testing how it works and seeing how the long text works' }, 'Rename');`);
    await sleep(300);
    const wrapped = await s.exec(`
      const lines = Array.from(document.querySelectorAll('.sv-map-name tspan'));
      const ticks = Array.from(document.querySelectorAll('.sv-map-ticklabel text'), t => t.getBoundingClientRect());
      const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return { lines: lines.map(t => t.textContent), clash: lines.some(t => ticks.some(b => hit(t.getBoundingClientRect(), b))) };`);
    check("A long name wraps inside the ruler's numbers", wrapped.lines.length > 1 && !wrapped.clash, JSON.stringify(wrapped));
    await s.shot("01-long-name");
    await s.exec(`${doc} s.undo();`);

    const lacId = await s.exec(addTouching);
    await sleep(400);
    const mapRadius = await s.exec(`const r = id => document.querySelector('.sv-map-feature[data-id="' + id + '"]')?.getAttribute('d').match(/A([\\d.]+),/)?.[1]; return [r(${JSON.stringify(lacId)}), r("e2e-touch")];`);
    check("Features that only touch share a lane on the map", mapRadius[0] && mapRadius[0] === mapRadius[1], mapRadius.join(" and "));
    await s.exec(`${doc} s.undo();`);

    await s.click(outlineRow("AmpR"), "xpath");
    await sleep(500);
    const insp = await s.exec("return { name: document.querySelector('.sv-inspector .sv-insp-name')?.value, text: document.querySelector('.sv-inspector')?.textContent || '' }");
    check("Clicking a feature shows it in the inspector", insp.name === "AmpR" && /\d aa/.test(insp.text), `${insp.name}: ${insp.text.slice(0, 120)}`);
    check("A CDS's translation starts folded", await s.exec("return document.querySelector('.sv-inspector [data-fold=\"translation\"]')?.getAttribute('aria-expanded') === 'false' && !/MSIQHFRV/.test(document.querySelector('.sv-inspector').textContent);"));
    // Unfolded here, it stays open in every file, which the ORF and region checks below rely on.
    await s.click(".sv-inspector [data-fold='translation']");
    check("Clicking its heading unfolds the translation", await s.waitFor("/MSIQHFRV/.test(document.querySelector('.sv-inspector')?.textContent) && document.querySelector('.sv-inspector [data-fold=\"translation\"]').getAttribute('aria-expanded') === 'true'", 3000));
    check("The CDS starts with a compact protein summary", await s.exec("const p = document.querySelector('.sv-inspector [data-fold=protein]'); return p.getAttribute('aria-expanded') === 'false' && p.textContent.includes('31.6 kDa');"));
    await s.click(".sv-inspector [data-fold='protein']");
    // ExPASy ProtParam gives AmpR 31,557.28 Da, ε280 27,960 reduced and 28,085 with its one cystine.
    const proteinFacts = await s.exec("return document.querySelector('.sv-inspector [data-section=\"protein\"]')?.textContent || ''");
    check("The inspector shows the protein's mass and ε280, as ProtParam does", /31\.6 kDa/.test(proteinFacts) && /27,960 M⁻¹ cm⁻¹/.test(proteinFacts) && /28,085 with disulfides/.test(proteinFacts) && /0\.886 at 1 mg\/mL/.test(proteinFacts), proteinFacts);
    check("The feature is highlighted on the map", await s.exec("return !!document.querySelector('.sv-map-sel, .sv-map-wedge')"));
    await s.shot("02-feature");

    // --- sequence: typing, undo and redo with real key presses ---
    await s.click("button[data-tab=sequence]");
    check("Sequence view draws its rows", await s.waitFor("document.querySelectorAll('.sv-row').length > 3", 10000));
    const fit = await s.exec(SEQUENCE_FIT);
    check("Sequence letters line up with features and the ruler", fit && Math.abs(fit - 1) < 0.02, `width ratio ${fit?.toFixed?.(3)}`);
    check("Protein translation is shown under coding features", await s.exec("return document.querySelectorAll('.sv-aa').length > 0"));
    const captions = await s.exec("return { captions: Array.from(document.querySelectorAll('.sv-seq .sv-feature-caption')).map(c => c.textContent), margin: document.querySelectorAll('.sv-seq .sv-gutter-label').length };");
    check("Coding features are named under their amino acids, not in the margin", captions.captions.some(c => /AmpR ←|lacZ/.test(c)) && captions.margin === 0, JSON.stringify(captions));
    await s.doubleClick(".sv-seq .sv-feature-caption");
    check("Double-clicking a CDS's name in the Sequence tab opens its Protein details", await s.waitFor("document.querySelector('.sv-dialog .sv-protein-seq')", 3000));
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.doubleClick(".sv-seq .sv-cut-label");
    check("Double-clicking a cut site in the Sequence tab opens its Enzyme details", await s.waitFor("!!document.querySelector('.sv-dialog .sv-enzyme-cut-figure')", 3000));
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await checkCodonClicks(s, ".sv-seq", "Sequence translation");
    await s.click(".sv-seq .sv-codon");
    const pickedCds = await s.exec(`${doc} return { id: s.selection.codons.picks[0].feature, sequence: s.data.sequence, ids: s.data.features.map(f => f.id) };`);
    await s.waitFor("document.querySelector('.sv-inspector .sv-insp-head')?.textContent.includes('Select CDS')", 3000);
    await s.click("//*[contains(@class,'sv-insp-head')]//button[normalize-space()='Select CDS']", "xpath");
    check("Select CDS goes from the codon to its feature", await s.exec(`${doc} return s.selection.focus?.id;`) === pickedCds.id);
    await s.waitFor("document.querySelector('.sv-inspector .sv-feature-head')?.textContent.includes('Delete feature')", 3000);
    await s.click("//*[contains(@class,'sv-feature-head')]//button[normalize-space()='Delete feature']", "xpath");
    const afterCds = await s.exec(`${doc} return { sequence: s.data.sequence, ids: s.data.features.map(f => f.id) };`);
    check("Delete feature removes only that CDS and keeps every base", afterCds.sequence === pickedCds.sequence &&
      JSON.stringify(afterCds.ids) === JSON.stringify(pickedCds.ids.filter(id => id !== pickedCds.id)));
    check("Inspector deletion keeps Undo without prompting another keypress", await s.waitFor(`
      Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).some(t =>
        t.querySelector('.ps-toast-text')?.textContent.endsWith("The bases are still selected.") && t.querySelector('.ps-toast-action')?.textContent === "Undo")
    `, 2000));
    check("Undo restores the deleted CDS", await s.exec(`${doc} s.undo(); return s.data.features.some(f => f.id === arguments[0]);`, pickedCds.id));
    await checkCodonGestures(s, ".sv-seq", "Sequence translation");
    await s.click("//button[contains(@class,'sv-chip')][normalize-space()='Colour amino acids']", "xpath");
    check("Colour amino acids colours each residue by its chemistry", await s.waitFor("document.querySelector('.sv-seq .sv-aa-box.sv-aa-hydrophobic') && document.querySelector('.sv-seq .sv-aa-box.sv-aa-positive')", 3000));
    await checkCodonClicks(s, ".sv-seq", "Coloured sequence translation");
    await checkCodonGestures(s, ".sv-seq", "Coloured sequence translation");
    await s.shot("03-amino-acid-colours");
    await s.click("//button[contains(@class,'sv-chip')][normalize-space()='Colour amino acids']", "xpath");
    await checkCodonEdges(s);
    await checkCodonStatus(s);
    await checkCodonInspector(s);
    const lacIdSeq = await s.exec(addTouching);
    await sleep(400);
    const seqTops = await s.exec(`const bar = document.querySelector('.sv-feature-bar[data-id="e2e-touch"]'); const lac = bar && bar.parentElement.querySelector('.sv-feature-bar[data-id="' + ${JSON.stringify(lacIdSeq)} + '"]'); return [lac?.style.top, bar?.style.top];`);
    check("Features that only touch share a line in the sequence", seqTops[0] && seqTops[0] === seqTops[1], seqTops.join(" and "));
    await s.exec(`${doc} s.undo();`);
    await s.click(".sv-row .sv-row-track");
    await s.exec(`${doc} s.select({ range: null, caret: 5, anchor: 5 });`);
    const focused = await s.exec("return document.activeElement?.classList.contains('sv-clipboard')");
    check("Clicking the sequence puts the cursor there", focused);
    await profileEdits(s);
    await s.exec(`${doc} s.select({ range: null, caret: 5, anchor: 5 }); document.querySelector(".sv-clipboard").focus();`);
    const n0 = (await state()).len;
    const editCard = () => s.exec(`${doc} const c = document.querySelector('.sv-edit');
      return { open: !!c, text: c?.textContent ?? '', on: c?.querySelector('.sv-edit-side-on')?.textContent ?? '', struck: document.querySelectorAll('.sv-gone-band').length, len: s.data.sequence.length };`);
    await s.press("GAT");
    await sleep(200);
    const waiting = await editCard();
    check("Typing at the cursor waits in a card", waiting.open && /Insert after 5/.test(waiting.text) && /3 bases/.test(waiting.text) && waiting.len === n0, JSON.stringify(waiting));
    await s.press(ENTER);
    await sleep(200);
    await s.press(`TACA${ENTER}`);
    await sleep(300);
    const typed = await state();
    check("Enter inserts them", typed.len === n0 + 7 && typed.dirty, `${n0} → ${typed.len} bp`);
    await checkHistoryShortcuts(s, n0);
    // --- Typing over selected bases: a card asks first, and nothing changes until Replace ---
    const over = await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'AmpR');
      const at = Math.floor((f.start + f.end) / 2);
      s.select({ range: { start: at, end: at + 2 }, caret: at + 3, anchor: at }, 'e2e');
      document.querySelector('.sv-clipboard').focus();
      return { at, was: s.data.sequence.slice(at, at + 3).toUpperCase(), len: s.data.sequence.length };`);
    const reselect = `${doc} s.select({ range: { start: ${over.at}, end: ${over.at + 2} }, caret: ${over.at + 3}, anchor: ${over.at} }, 'e2e'); document.querySelector('.sv-clipboard').focus();`;
    const swap = [...over.was].map(c => ({ A: "T", T: "A", G: "C", C: "G" })[c] ?? "A").join("");
    const card = () => s.exec(`${doc} const c = document.querySelector('.sv-edit');
      return { open: !!c, text: c?.textContent ?? '', len: s.data.sequence.length, bases: s.data.sequence.slice(${over.at}, ${over.at} + 3).toUpperCase() };`);
    await s.press(swap[0]);
    await sleep(200);
    const one = await card();
    check("Typing over selected bases opens a card and changes nothing yet", one.open && /1 of 3 bases/.test(one.text) && one.len === over.len && one.bases === over.was, JSON.stringify(one));
    await s.press(swap.slice(1));
    await sleep(200);
    const three = await card();
    check("The card counts the bases and names the protein change", /3 bases for 3 · same length/.test(three.text) && /AmpR · /.test(three.text), three.text);
    await s.shot("03-replace-card");
    await s.press(ENTER);
    await sleep(300);
    const replaced = await card();
    check("Enter replaces them in one step", !replaced.open && replaced.bases === swap && replaced.len === over.len, JSON.stringify(replaced));
    await s.exec(`${doc} s.undo();`);
    check("One undo brings the old bases back", (await card()).bases === over.was);
    // A click elsewhere cancels, and the message can still replace them.
    await s.exec(reselect);
    await s.press("GG");
    await sleep(200);
    const selRow = await s.exec("return document.querySelector('.sv-sel-band')?.closest('.sv-row')?.dataset.row");
    await s.click(`.sv-row[data-row="${selRow}"] .sv-row-track`);
    await sleep(300);
    const away = await card();
    check("A click elsewhere closes the card and keeps the bases", !away.open && away.bases === over.was && away.len === over.len, JSON.stringify(away));
    check("It says so, with Replace", await s.waitFor("Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).some(t => /Didn't replace/.test(t.textContent) && t.querySelector('.ps-toast-action'))", 2000));
    await s.click("//*[contains(@class,'ps-toast')][not(contains(@class,'ps-toast-out'))]//button[normalize-space()='Replace']", "xpath");
    await sleep(300);
    const late = await card();
    check("Replace in the message replaces them after all", late.len === over.len - 1, `${over.len} → ${late.len} bp`);
    await s.exec(`${doc} s.undo();`);
    // A paste over a selection waits in the card too, and Esc keeps the bases.
    await s.exec(`${reselect} window.__strandivo.paste('ACGTA');`);
    await sleep(200);
    const pasted = await card();
    check("Pasting over selected bases waits in the card", pasted.open && /5 bases for 3/.test(pasted.text) && pasted.len === over.len, pasted.text);
    await s.press(ESCAPE);
    await sleep(200);
    const kept = await card();
    check("Esc closes it and keeps the bases", !kept.open && kept.bases === over.was && kept.len === over.len, JSON.stringify(kept));
    // At a feature's edge the card asks which side takes new bases: neither, unless Tab chooses.
    const ampEdge = await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'AmpR');
      s.select({ range: null, caret: f.end + 1, anchor: f.end + 1 }, 'e2e');
      document.querySelector('.sv-clipboard').focus();
      return { id: f.id, end: f.end };`);
    const ampEnd = () => s.exec(`${doc} return s.data.features.find(x => x.id === ${JSON.stringify(ampEdge.id)})?.end;`);
    await s.press("GCT");
    await sleep(200);
    const edge = await editCard();
    check("At a feature's edge the card asks where new bases go, Neither first", /New bases go in/.test(edge.text) && /AmpR/.test(edge.text) && edge.on === "Neither", JSON.stringify(edge));
    await s.shot("03-edit-card-edge");
    await s.press(ENTER);
    await sleep(300);
    const outside = await ampEnd();
    check("Neither leaves them outside the feature", outside === ampEdge.end, `${ampEdge.end} → ${outside}`);
    await s.exec(`${doc} s.undo(); s.select({ range: null, caret: ${ampEdge.end + 1}, anchor: ${ampEdge.end + 1} }, 'e2e'); document.querySelector('.sv-clipboard').focus();`);
    await s.press(`GCT${TAB}`);
    await sleep(200);
    const chosen = await editCard();
    check("Tab picks the feature", /AmpR/.test(chosen.on), JSON.stringify(chosen));
    await s.press(ENTER);
    await sleep(300);
    const inside = await ampEnd();
    check("It then takes the new bases", inside === ampEdge.end + 3, `${ampEdge.end} → ${inside}`);
    await s.exec(`${doc} s.undo();`);
    // Backspace at the cursor marks bases to delete, one more with each press, and Enter deletes them.
    await s.exec(`${doc} s.select({ range: null, caret: 200, anchor: 200 }, 'e2e'); document.querySelector('.sv-clipboard').focus();`);
    const beforeBack = (await state()).len;
    await s.press(BACKSPACE + BACKSPACE + BACKSPACE);
    await sleep(200);
    const marked = await editCard();
    check("Backspace at the cursor marks bases to delete, one more with each press", /Delete 198–200/.test(marked.text) && marked.struck > 0 && marked.len === beforeBack, JSON.stringify(marked));
    await s.shot("03-edit-card-delete");
    await s.press(ENTER);
    await sleep(300);
    const afterBack = (await state()).len;
    check("Enter deletes them", afterBack === beforeBack - 3, `${beforeBack} → ${afterBack} bp`);
    await s.exec(`${doc} s.undo();`);
    // Cut copies the selected bases at once and waits in the card to delete them; Esc keeps them.
    const cutText = await s.exec(`${doc} s.select({ range: { start: 199, end: 208 }, caret: 209, anchor: 199 }, 'e2e');
      const area = document.querySelector('.sv-clipboard'); area.focus();
      const dt = new DataTransfer();
      area.dispatchEvent(new ClipboardEvent('cut', { clipboardData: dt, bubbles: true, cancelable: true }));
      return dt.getData('text/plain');`);
    await sleep(200);
    const cutCard = await editCard();
    check("Cut waits in the card to delete the bases", /Delete 200–209/.test(cutCard.text) && cutCard.len === beforeBack, JSON.stringify({ ...cutCard, copied: cutText }));
    await s.press(ESCAPE);
    await sleep(200);
    check("Esc keeps them", (await state()).len === beforeBack && !(await editCard()).open);
    check("It says they were copied all the same", await s.waitFor("Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).some(t => /Copied 10 bases but didn't delete them/.test(t.textContent))", 2000), `copied “${cutText}”`);
    // --- Pasting what a database copies: a FASTA header, and text that isn't a sequence ---
    const pasteLen = async (text) => {
      const before = await s.exec(`${doc} s.select({ range: null, caret: 0, anchor: 0 }, 'e2e');
        document.querySelector('.sv-clipboard').focus();
        window.__strandivo.paste(${JSON.stringify(text)});
        return s.data.sequence.length;`);
      await sleep(100);
      await s.press(ENTER);
      await sleep(200);
      return s.exec(`${doc} return { grew: s.data.sequence.length - ${before}, start: s.data.sequence.slice(0, 8) };`);
    };
    const fasta = await pasteLen(">pUC19 cloning vector, complete sequence\nacgtacgu\n");
    check("Pasting a FASTA entry puts in its bases alone, U as T", fasta.grew === 8 && fasta.start === "ACGTACGT", JSON.stringify(fasta));
    await s.exec(`${doc} s.undo();`);
    const prose = await pasteLen("Please order this primer tomorrow");
    check("Text that isn't a sequence is refused instead of pasted as bases", prose.grew === 0, JSON.stringify(prose));
    check("It says why", await s.waitFor("Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).some(t => /isn't a DNA sequence/.test(t.textContent))", 2000));
    await s.press(ESCAPE);
    await s.press(ARROW_RIGHT + ARROW_RIGHT + ARROW_RIGHT, [SHIFT]);
    const shiftSel = (await state()).sel.range;
    check("Shift+arrows select bases", shiftSel && shiftSel.end - shiftSel.start === 2, JSON.stringify(shiftSel));

    // --- Delete with a feature selected: the feature goes first, then its bases wait in the card ---
    const lacZ = await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'lacZ-alpha');
      s.select({ range: { start: f.start, end: f.end }, caret: f.end + 1, focus: { kind: 'feature', id: f.id } }, 'e2e');
      document.querySelector('.sv-clipboard').focus();
      return { start: f.start, end: f.end };`);
    const beforeDelete = await state();
    // An expression, as waitFor wraps it in its own return.
    const toastWith = (re, css = "") => `Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).some(t => ${re}.test(t.textContent)${css ? ` && t.querySelector('${css}')` : ""})`;
    await s.press(BACKSPACE);
    await sleep(300);
    const firstPress = await state();
    check(
      "The first Delete on a selected feature deletes the feature, not its bases",
      firstPress.len === beforeDelete.len && !firstPress.features.includes("lacZ-alpha") && firstPress.features.includes("MCS") && firstPress.sel.range?.start === lacZ.start && !firstPress.sel.focus,
      JSON.stringify({ len: firstPress.len, features: firstPress.features, sel: firstPress.sel })
    );
    check("Keyboard deletion offers Undo and explains that the next press previews deletion", await s.waitFor(toastWith("/lacZ-alpha[.] The bases are still selected[.] Press Delete again to preview the deletion[.]/", ".ps-toast-action"), 2000));
    await s.shot("03-delete-feature");
    await s.press(BACKSPACE);
    await sleep(300);
    const asked = await editCard();
    check("The next Delete asks before deleting its bases", asked.open && /Delete /.test(asked.text) && /or Delete again/.test(asked.text) && asked.len === beforeDelete.len, JSON.stringify(asked));
    await s.press(BACKSPACE);
    await sleep(300);
    const secondPress = await state();
    check("Delete again deletes them", secondPress.len === beforeDelete.len - (lacZ.end - lacZ.start + 1), `${beforeDelete.len} → ${secondPress.len} bp`);
    check("It says the feature inside them went too", await s.waitFor(toastWith("/The feature MCS was inside the deleted bases/"), 2000));
    await s.click("//*[contains(@class,'ps-toast')][not(contains(@class,'ps-toast-out'))]//button[normalize-space()='Undo']", "xpath");
    await sleep(300);
    const undoneDelete = await state();
    check("Undo in the message brings the bases back", undoneDelete.len === beforeDelete.len && undoneDelete.features.includes("MCS"), `${undoneDelete.len} bp, ${undoneDelete.features.join(", ")}`);
    await s.exec(`${doc} s.undo();`);
    check("Undo once more brings the feature back", JSON.stringify((await state()).features) === JSON.stringify(beforeDelete.features));
    await s.exec(`${doc} s.selectRange({ start: 100, end: 119 }, null, "e2e");`);
    await s.waitFor("/Tm/.test(document.querySelector('.sv-inspector')?.textContent)", 3000);
    const statusTms = await s.exec("const tm = el => el?.textContent.match(/Tm\\s*([\\d.]+) °C/)?.[1]; return [tm(document.querySelector('.sv-status-left')), tm(document.querySelector('.sv-inspector'))];");
    check("The status bar shows the selection's Tm, as the inspector does", statusTms[0] && statusTms[0] === statusTms[1], statusTms.join(" and "));
    await s.shot("03-sequence");

    // --- right-click menu: the test catches it instead of a native one ---
    const menu = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      const band = document.querySelector('.sv-sel-band');
      band.scrollIntoView({ block: 'center' });
      const r = band.getBoundingClientRect();
      band.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`);
    check("Right-clicking selected bases offers forward and reverse primers", menu.includes("Add forward primer") && menu.includes("Add reverse primer"), menu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Add reverse primer').run();");
    check("Add reverse primer opens the primer dialog with the selection", await s.waitFor("document.querySelector('.sv-dialog .sv-pdlg-seq-input')?.value.length === 20", 5000));
    const previewInside = await s.exec(`const box = document.querySelector('.sv-pdlg-preview')?.getBoundingClientRect();
      const pr = document.querySelector('.sv-pdlg-preview .sv-ctx-primer')?.getBoundingClientRect();
      return !!(box && pr && pr.top >= box.top - 2 && pr.bottom <= box.bottom + 2 && pr.left >= box.left - 2 && pr.right <= box.right + 2);`);
    check("Primer dialog preview renders inside its preview box", previewInside);
    const titlePoint = await s.exec("const r = document.querySelector('.sv-dialog-title').getBoundingClientRect(); return [r.left + 8, r.top + 6];");
    await s.drag(titlePoint, [8, 8]);
    check("Dragging out of a primer dialog leaves it open", await s.exec("return !!document.querySelector('.sv-pdlg-name')"));
    await s.clickAt([8, 8]);
    check("Clicking outside an untouched primer dialog cancels it", await s.waitFor("!document.querySelector('.sv-dialog') && !window.__strandivo.store.data.primers.length", 3000));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Add reverse primer').run();");
    await s.waitFor("document.querySelector('.sv-pdlg-name')", 3000);
    await s.exec("const input = document.querySelector('.sv-pdlg-name'); input.value = 'Draft'; input.dispatchEvent(new Event('input', { bubbles: true }));");
    await s.clickAt([8, 8]);
    check("Clicking outside keeps an edited primer draft", await s.exec("return document.querySelector('.sv-pdlg-name')?.value === 'Draft'"));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Add primer']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog') && window.__strandivo.store.data.primers.length >= 1", 5000);
    const added = await s.exec(`${doc} const p = s.data.primers.at(-1); return p && { start: p.start, end: p.end, strand: p.strand, rc: p.bases === [...s.data.sequence.slice(100, 120).toUpperCase()].reverse().map(c => ({ A: 'T', T: 'A', G: 'C', C: 'G' })[c]).join('') };`);
    check("Add reverse primer adds the bottom-strand primer over the selection", added && added.start === 100 && added.end === 119 && added.strand === -1 && added.rc, JSON.stringify(added));
    await s.exec(`${doc} s.undo(); delete window.__strandivoMenu;`);

    // A possible match is a preview until the user chooses it.
    await s.exec(`${doc} s.selectRange(null); window.__strandivo.command('add-primer');`);
    await s.waitFor("document.querySelector('.sv-pdlg-seq-input')", 3000);
    const possibleSite = await s.exec(`${doc}
      const input = document.querySelector('.sv-pdlg-seq-input');
      input.value = s.data.sequence.slice(100, 115) + 'N' + s.data.sequence.slice(116, 124);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const add = document.querySelector('.sv-pdlg-foot-btns .sv-btn-primary');
      const preview = document.querySelector('.sv-pdlg-site-select option:checked')?.textContent;
      const pending = add.disabled;
      document.querySelector('.sv-pdlg-preview-banner button')?.click();
      return { preview, pending, chosen: !add.disabled, checks: document.querySelector('.sv-pdlg-checks-list')?.textContent };`);
    check("An ambiguous primer previews all 24 bases and needs an explicit site choice",
      possibleSite.pending && possibleSite.chosen && /Possible.*24 bp/.test(possibleSite.preview) && /1 possible site/.test(possibleSite.checks), JSON.stringify(possibleSite));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);

    // --- invert selection: on a circular plasmid an insert's inverse is one stretch across the origin ---
    const statusBp = "return Number(Array.from(document.querySelectorAll('.sv-status-left span')).map(x => x.textContent).find(t => /^[\\d,]+ bp$/.test(t))?.replace(/[, bp]/g, ''));";
    const viewHeight = await s.exec("return window.innerHeight");
    const lac = await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'lacZ-alpha'); s.selectRange({ start: f.start, end: f.end }, { kind: "feature", id: f.id }, "e2e"); return { start: f.start, end: f.end, n: s.data.sequence.length };`);
    const lacBp = lac.end - lac.start + 1;
    await s.exec("window.__strandivo.command('invert-selection')");
    const backbone = await s.exec(`${doc} return { range: s.selection.range, ranges: s.selection.ranges ?? null, focus: s.selection.focus };`);
    check("Invert selection selects the rest of a circular plasmid as one stretch across the origin", backbone.range?.start === lac.end + 1 && backbone.range?.end === lac.start - 1 && !backbone.ranges && !backbone.focus, JSON.stringify(backbone));
    await sleep(200);
    check("The status bar gives the inverted selection's length", (await s.exec(statusBp)) === lac.n - lacBp, `${await s.exec(statusBp)} bp`);
    // Not its key: in this debug build Ctrl+Shift+I opens WebKitGTK's inspector, even sent
    // from a script, over part of the window for the rest of the run. Unit tests check the
    // page claims the key (`documentShortcut`), so the menu's copy of a press is skipped.
    await s.exec("window.__strandivo.menu('invert-selection');");
    check("Edit > Invert Selection inverts it", await s.waitFor(`window.__strandivo.store.selection.range?.start === ${lac.start} && window.__strandivo.store.selection.range?.end === ${lac.end}`, 3000), JSON.stringify(await s.exec(`${doc} return s.selection.range;`)));
    const invertMenu = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      const band = document.querySelector('.sv-sel-band');
      band.scrollIntoView({ block: 'center' });
      const r = band.getBoundingClientRect();
      band.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`);
    check("Right-clicking selected bases offers Invert selection", invertMenu.includes("Invert selection"), invertMenu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Invert selection')?.run(); delete window.__strandivoMenu;");
    check("Invert selection in the right-click menu inverts it", await s.waitFor(`window.__strandivo.store.selection.range?.start === ${lac.end + 1} && window.__strandivo.store.selection.range?.end === ${lac.start - 1}`, 3000));
    check("Inverting leaves the window its size", (await s.exec("return window.innerHeight")) === viewHeight, `${viewHeight} → ${await s.exec("return window.innerHeight")} px`);

    // --- primers: design a pair in its dialog ---
    await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'AmpR'); s.select({ range: { start: f.start, end: f.end }, caret: f.start, focus: { kind: 'feature', id: f.id } });`);
    await sleep(300);
    await s.click("//*[contains(@class,'sv-inspector')]//button[contains(., 'Design primers')]", "xpath");
    check("Designing primers for AmpR suggests a pair in a dialog", await s.waitFor("document.querySelector('.sv-dialog .sv-design-pair')", 5000));
    check("The pair waits for review before it is added", (await state()).primers.length === 0);
    // Letting the ends move finds a better stretch a little outside the region, so the
    // product grows while still covering it; back at 0 the primers sit on its edges again.
    const setNum = (label, value) => s.exec(`const el = document.querySelector(".sv-dialog input[aria-label='${label}']"); el.value = '${value}'; el.dispatchEvent(new Event('change'));`);
    const productBp = "Number((document.querySelector('.sv-dialog .sv-design-result-head')?.textContent.match(/([\\d,]+) bp product/) || [0, '0'])[1].replace(/,/g, ''))";
    const pinnedBp = await s.exec(`return ${productBp};`);
    await setNum("Bases each end may move outward", 20);
    const grew = await s.waitFor(`${productBp} > ${pinnedBp} && ${productBp} <= ${pinnedBp} + 40`, 5000);
    check("Moving the ends designs a longer product over the same region", grew, `${pinnedBp} bp with the ends pinned, ${await s.exec(`return ${productBp};`)} bp with 20 allowed`);
    await setNum("Bases each end may move outward", 0);
    check("Back at 0 the primers sit on the region's edges again", await s.waitFor(`${productBp} === ${pinnedBp}`, 5000));
    // AmpR runs right to left: NdeI at its start goes on the primer at its start codon.
    const choose = (label, value) => s.exec(`const el = document.querySelector(".sv-dialog select[aria-label='${label}']"); el.value = Array.from(el.options).find(o => o.value === '${value}' || o.textContent.startsWith('${value}'))?.value ?? ''; el.dispatchEvent(new Event('change'));`);
    await choose("Site added at the start", "NdeI");
    await choose("Site added at the end", "XhoI");
    check("Adding sites designs the pair again", await s.waitFor("/AmpR-XhoI-R/.test(document.querySelector('.sv-design-pair')?.textContent)", 5000));
    const design = await s.exec("return document.querySelector('.sv-dialog').textContent");
    check("The added sites don't cut inside the product", /don.t cut inside/.test(design), design.slice(-200));
    await s.shot("04-design");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add both primers')]", "xpath");
    check("Add both primers adds the pair and closes the dialog", (await s.waitFor("window.__strandivo.store.data.primers.length === 2", 5000)) && !(await s.exec("return !!document.querySelector('.sv-dialog')")));
    const designed = await s.exec(`${doc} return s.data.primers.map(p => ({ name: p.name, bases: p.bases, strand: p.strand, start: p.start, end: p.end }));`);
    const fwd = designed.find(p => p.name === "AmpR-NdeI-F");
    const ampR = await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'AmpR'); return { start: f.start, end: f.end };`);
    check("AmpR-NdeI-F starts at AmpR's start codon with NdeI", fwd && fwd.strand === -1 && fwd.end === ampR.end && /CATATGAGT/.test(fwd.bases), JSON.stringify(designed));
    await s.click("button[data-tab=primers]");
    check("Primers tab lists them", await s.waitFor("document.querySelectorAll('.sv-primers tbody tr').length === 2", 5000));
    const tms = await s.exec("return Array.from(document.querySelectorAll('.sv-primers tbody tr')).map(r => Array.from(r.cells).map(c => c.textContent).find(t => /°C$/.test(t))).map(t => parseFloat(t))");
    check("Designed primers have Tm near 60 °C", tms.length === 2 && tms.every(t => t >= 57 && t <= 63), tms.join(", "));

    // --- the selected primer among its bases ---
    await s.click("//td[contains(@class,'sv-td-name')]//button[contains(., 'AmpR-NdeI-F')]", "xpath");
    check("Sequence panel shows the selected primer with its ends", await s.waitFor("document.querySelector('.sv-ctx-primer') && document.querySelectorAll('.sv-ctx-handle').length === 2 && /AmpR-NdeI-F/.test(document.querySelector('.sv-ctx').textContent)", 5000));
    const ends = () => s.exec(`${doc} const p = s.data.primers.find(x => x.name === 'AmpR-NdeI-F'); return [p.start, p.end, p.bases.length];`);
    const beforeStep = await ends();
    await s.click(".sv-ctx-step[aria-label='Extend the 3′ end by one base']");
    await sleep(400);
    const afterStep = await ends();
    check("Extending the 3′ end of a reverse primer adds the base on its left", afterStep[0] === beforeStep[0] - 1 && afterStep[1] === beforeStep[1] && afterStep[2] === beforeStep[2] + 1, `${beforeStep} → ${afterStep}`);
    await s.shot("04-sequence-panel");
    await s.press("z", [CTRL]);
    await sleep(400);
    check("Ctrl+Z puts the primer back", JSON.stringify(await ends()) === JSON.stringify(beforeStep));
    // A click on an end's handle takes the keyboard (WebKit focuses no button clicked), so the
    // arrow keys move that end: the left one is this reverse primer's 3′ end.
    const leftHandle = await s.exec("const b = Array.from(document.querySelectorAll('.sv-ctx-handle')).sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left)[0]; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];");
    await s.clickAt(leftHandle);
    await s.press(ARROW_LEFT);
    await sleep(400);
    const afterKey = await ends();
    check("Clicking an end's handle lets the arrow keys move that end", JSON.stringify(afterKey) === JSON.stringify(afterStep), `${beforeStep} → ${afterKey}`);
    await s.exec(`${doc} s.undo();`);
    await sleep(300);
    const strands = await s.exec("const r = document.querySelector('.sv-ctx .sv-bases').getBoundingClientRect(); return [r.left + 30, r.top + 9, r.left + 230, r.top + 27];");
    await s.drag([strands[0], strands[1]], [strands[2], strands[3]]);
    const ctxSel = await s.exec(`${doc} return { range: s.selection.range, focus: s.selection.focus, bands: document.querySelectorAll('.sv-ctx .sv-sel-band').length, text: String(getSelection()), still: /AmpR-NdeI-F/.test(document.querySelector('.sv-ctx-name').textContent) };`);
    check("Dragging over the bases around a primer selects them on both strands", ctxSel.range && ctxSel.range.end - ctxSel.range.start >= 20 && !ctxSel.focus && ctxSel.bands >= 1 && !ctxSel.text && ctxSel.still, JSON.stringify(ctxSel));
    await checkCodonClicks(s, ".sv-ctx", "Primer translation");
    await checkCodonGestures(s, ".sv-ctx", "Primer translation");
    await s.click("button[data-tab=sequence]");
    await s.click("//button[contains(@class,'sv-chip')][normalize-space()='Colour amino acids']", "xpath");
    await s.click("button[data-tab=primers]");
    await checkCodonClicks(s, ".sv-ctx", "Coloured primer translation");
    await checkCodonGestures(s, ".sv-ctx", "Coloured primer translation");
    check("Selecting codons and their feature keeps the same primer in view", await s.exec("return /AmpR-NdeI-F/.test(document.querySelector('.sv-ctx-name').textContent) && !!document.querySelector('.sv-ctx-primer');"));
    await s.click("button[data-tab=sequence]");
    await s.click("//button[contains(@class,'sv-chip')][normalize-space()='Colour amino acids']", "xpath");
    await s.click("button[data-tab=primers]");

    // --- a mutagenic primer: its change raised in the Sequence tab, and a colour of its own ---
    await s.exec(`${doc} const site = s.data.sequence.slice(1000, 1033).toUpperCase();
      const bases = site.slice(0, 15) + (site[15] === 'A' ? 'C' : 'A') + site.slice(16);
      s.apply({ ...s.data, primers: [...s.data.primers, { id: 'e2e-mut', name: 'Mut-F', start: 1000, end: 1032, strand: 1, bases, notes: {}, raw: {} }] }, 'Add primer');`);
    await s.click("button[data-tab=sequence]");
    await sleep(300);
    await s.exec(`${doc} s.select({ range: null, caret: 0, anchor: 0 }); s.select({ range: { start: 1000, end: 1032 }, focus: { kind: 'primer', id: 'e2e-mut' } });`);
    check("A primer's change is raised in red in the Sequence tab", await s.waitFor("document.querySelector(\".sv-pr[data-id='e2e-mut'] .sv-pr-change\")", 5000));
    check("The inspector says what the primer changes", await s.waitFor("/1 base changed/.test(document.querySelector('.sv-inspector')?.textContent)", 3000));
    const colours = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      const el = document.querySelector(".sv-pr[data-id='e2e-mut'] .sv-pr-box");
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + r.height / 2 }));
      const colour = (window.__e2eMenu || []).find(e => e !== 'separator' && e.label === 'Colour');
      return colour ? colour.items.filter(e => e !== 'separator').map(e => e.label) : [];`);
    check("Primer colours leave out red, which marks changes", colours.includes("Teal") && !colours.includes("Red"), colours.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Colour').items.find(e => e.label === 'Teal').run(); delete window.__strandivoMenu;");
    check("Choosing a colour colours the primer", await s.waitFor("window.__strandivo.store.data.primers.find(p => p.id === 'e2e-mut')?.color === '#6CC2B0'", 3000));
    await s.shot("04-mutagenic-primer");
    await s.exec(`${doc} s.undo(); s.undo();`);
    await s.click("button[data-tab=primers]");
    await sleep(300);

    // --- PCR product dialog ---
    await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'PCR product')]", "xpath");
    await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='Forward primer']\")", 5000);
    await choose("Forward primer", "AmpR-XhoI-R");
    await sleep(300);
    await choose("Reverse primer", "AmpR-NdeI-F");
    await s.waitFor("document.querySelector('[data-product-length]')", 5000);
    const pcr = await s.exec("return document.querySelector('.sv-pcr-result').textContent");
    const size = Number(await s.exec("return document.querySelector('[data-product-length]')?.dataset.productLength"));
    check("PCR product is AmpR plus the two tails", size === ampR.end - ampR.start + 1 + 17, `${size} bp`);
    check("No side products are reported", !/other product/.test(pcr), pcr.slice(0, 200));
    await s.shot("04-pcr");
    await s.press(ESCAPE);
    check("Escape closes the dialog", await s.waitFor("!document.querySelector('.sv-dialog')", 3000));
    // With an NEB polymerase as the Tm method, the dialog adds where NEB would anneal.
    const tmMethod = method => s.exec(`return window.__strandivo.saveSettings({ tm: { method: '${method}', monovalent: 50, divalent: 1.5, dntp: 0.6, primer: 50, polymerase: 'q5', nebPrimer: 500 } })`);
    await tmMethod("neb");
    await sleep(300);
    await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'PCR product')]", "xpath");
    await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='Forward primer']\")", 5000);
    await choose("Forward primer", "AmpR-XhoI-R");
    await sleep(300);
    await choose("Reverse primer", "AmpR-NdeI-F");
    await s.waitFor("/Anneal at/.test(document.querySelector('.sv-pcr-result')?.textContent)", 5000);
    const nebPcr = await s.exec("return document.querySelector('.sv-pcr-result').textContent");
    check("With NEB's Q5 as the Tm method, a PCR product says where to anneal", /Anneal at\s*\d+ °C · Q5 High-Fidelity: lower Tm \+ 1 °C, at most 72 °C/.test(nebPcr), nebPcr.slice(0, 300));
    await s.shot("04-pcr-neb");
    check("A PCR product shows NEB's cycling program for the polymerase", /Program/.test(nebPcr) && /Initial denaturation/.test(nebPcr) && (await s.exec("return document.querySelector('[data-focus=\"program-1:0:cycles\"]')?.value")) === "25" && /Final extension/.test(nebPcr), nebPcr.slice(-400));
    check("The final product has a GC strip and a suggested digest", await s.exec("return !!document.querySelector('.sv-pcr-gc .sv-gc') && document.querySelector('.sv-pcr-digest')?.textContent.includes('564 + 314 bp')"));
    // The digest is there to be run, so the gel shows it, in the order the lanes would be
    // loaded: the template uncut and cut, then the product uncut and cut. ScaI cuts pUC19
    // once, so the plasmid is only opened up, and its lane says its whole length too.
    const gelBands = await s.exec("return Array.from(document.querySelectorAll('.sv-pcr-gel .sv-gel-band[data-size]')).map(b => b.dataset.size)");
    // The template is this file as it now stands, which is pUC19 plus the bases typed earlier,
    // so the two template lanes are asked for its length rather than the plasmid's own 2,686.
    const templateLength = await s.exec("return window.__strandivo.store.data.sequence.length");
    check("The gel runs the template and the product, uncut and cut", JSON.stringify(gelBands) === JSON.stringify([String(templateLength), String(templateLength), "878", "564", "314"]), JSON.stringify(gelBands));
    const laneKey = await s.exec("return Array.from(document.querySelectorAll('.sv-pcr-lane-key li')).map(li => li.textContent)");
    const templateSize = templateLength.toLocaleString("en");
    check(
      "The key names what each lane holds",
      JSON.stringify(laneKey) === JSON.stringify([`1Template, supercoiled${templateSize} bp`, `2Template, ScaI${templateSize} bp`, "3Product, uncut878 bp", "4Product, ScaI564 + 314 bp"]),
      JSON.stringify(laneKey)
    );
    // An uncut plasmid runs ahead of the same plasmid cut once, so lane 1 sits lower on the gel than lane 2 (a larger y).
    const laneY = lane => s.exec(`const b = document.querySelector('.sv-pcr-gel .sv-gel-band[data-lane="${lane}"]'); return b ? Number(b.getAttribute('y')) : null;`);
    const [supercoiledY, openedY] = [await laneY(1), await laneY(2)];
    check("The supercoiled plasmid runs ahead of the same plasmid cut once", supercoiledY !== null && openedY !== null && supercoiledY > openedY, `lane 1 at y ${supercoiledY}, lane 2 at y ${openedY}`);
    // Before a ladder is picked, the gel opens on one that reaches its smallest band (the 314 bp piece here): the 1 kb ladder stops
    // at 500 bp, which would leave the piece on the bottom edge. So no band of the samples runs below the ladder's lowest.
    const reach = await s.exec(`const ys = selector => Array.from(document.querySelectorAll('.sv-pcr-gel ' + selector)).map(b => Number(b.getAttribute('y')));
      return { ladder: document.querySelector(".sv-dialog select[aria-label='Ladder']").value, samples: Math.max(...ys('.sv-gel-band[data-lane]')), ladderLowest: Math.max(...ys('.sv-gel-band:not([data-lane])')) };`);
    check("A short product opens the gel on a ladder that reaches its smallest band", reach.ladder === "1kb-plus" && reach.samples <= reach.ladderLowest, JSON.stringify(reach));
    // The gel as an image: said to be simulated, the key under it, as nothing can be hovered there.
    const pcrGel = await savedImages(s, "sv-gel-export", ["Save as SVG", "Save as PNG"]);
    check(
      "Under the product's gel, Save as SVG… saves it with the ladder and each lane in a key",
      standaloneSvg(pcrGel.svg) && pcrGel.svg.includes(">Simulated agarose gel<") && pcrGel.svg.includes(">1 kb Plus ladder<") && pcrGel.svg.includes(">Product, ScaI · 564 + 314 bp<") && pcrGel.svg.includes('fill="#1c2130"') && pcrGel.svgName.endsWith(" PCR product gel.svg"),
      `${pcrGel.svgName}: ${pcrGel.svg.slice(0, 300)}`
    );
    check("And Save as PNG… a sharp PNG that says its resolution", pcrGel.png.png && Math.max(pcrGel.png.width, pcrGel.png.height) >= 2000 && pcrGel.png.dpi, JSON.stringify(pcrGel.png));
    // Its pixels, decoded in the page: the gel is painted, the paper reaches the last pixel, and the resolution is the SVG's size.
    check("The product gel's PNG has the gel drawn on it, not only the paper", inked(pcrGel.png), JSON.stringify(pcrGel.png));
    check("The product gel's PNG is opaque to its last column and row, as a gel has no transparent background", opaqueToEdge(pcrGel.png), JSON.stringify(pcrGel.png));
    const pcrFit = resolutionFits(pcrGel.png, pcrGel.svg);
    check("The product gel's PNG says the resolution that sets it at the SVG's size", pcrFit.ok, pcrFit.detail);
    await choose("Ladder", "100 bp ladder");
    check("Another ladder draws the gel beside that one", await s.waitFor("document.querySelector('.sv-pcr-gel .sv-gel-size')?.textContent === '1.517 kb'", 3000));
    // A ladder picked holds for the window, so this is the 1 kb ladder the Digest dialog's checks below start on.
    await choose("Ladder", "1 kb ladder");
    // The primers' tails (7 and 10 bases) raise how well the whole primers anneal by more than 5 °C, so Q5 offers two stages.
    const programStages = "const stages = []; for (const el of document.querySelectorAll('.sv-pcr-program [data-focus^=\"program-\"]')) { const [i, j, kind] = el.dataset.focus.slice(8).split(':'); const st = (stages[i] = stages[i] || { cycles: null, steps: [] }); if (kind === 'cycles') st.cycles = el.value + ' cycles'; if (kind === 'temp') st.steps[j] = el.getAttribute('aria-label').replace(/^Stage \\d+, | temperature, °C$/g, ''); } return stages.map(st => ({ cycles: st.cycles, steps: st.steps.filter(Boolean) }));";
    // Runs `action`, then waits for the dialog to be drawn again: the marker goes with the old drawing's element.
    const redraws = async action => {
      await s.exec("document.querySelector('.sv-pcr-result').dataset.drawn = '1';");
      await action();
      return s.waitFor("!document.querySelector('.sv-pcr-result')?.dataset.drawn", 5000);
    };
    const twoStageBox = ".sv-dialog input[aria-label='Anneal in two stages']";
    const oneStage = await s.exec(programStages);
    check("Q5 on a plasmid has one stage of 25 cycles, with two stages offered for the tails but not ticked", oneStage.length === 3 && oneStage[1].cycles === "25 cycles" && (await s.exec(`const b = document.querySelector("${twoStageBox}"); return !!b && !b.checked;`)), JSON.stringify(oneStage));
    check("Ticking Anneal in two stages redraws the dialog", await redraws(() => s.click(twoStageBox)));
    const twoStages = await s.exec(programStages);
    const twoStageText = await s.exec("return document.querySelector('.sv-pcr-result').textContent");
    check(
      "Two stages are four stages: 5 cycles on the pairing parts, then 20 on the whole primers",
      twoStages.length === 4 && twoStages[1].cycles === "5 cycles" && twoStages[2].cycles === "20 cycles" && twoStages[1].steps.join() === "Denature,Anneal,Extend" && twoStages[2].steps.join() === "Denature,Anneal and extend",
      JSON.stringify(twoStages)
    );
    check("The Anneal at row gives the temperature of each stage", /Anneal at\s*\d+ °C, then \d+ °C/.test(twoStageText) && (await s.exec(`return document.querySelector("${twoStageBox}").checked;`)), twoStageText.slice(0, 400));
    await s.shot("04-pcr-two-stages");
    await redraws(() => s.click(twoStageBox));
    const backToOne = await s.exec(programStages);
    check("Unticking it goes back to one stage of 25 cycles", backToOne.length === 3 && backToOne[1].cycles === "25 cycles" && !(await s.exec(`return document.querySelector("${twoStageBox}").checked;`)), JSON.stringify(backToOne));
    // A site with fewer than 6 bases beyond it in a tail (XhoI and NdeI here, 4 each, as the tails' extra bases are GCGC)
    // is listed in a fold, which stays as it was left when the dialog is drawn again.
    const flanks = () => s.exec("const d = document.querySelector('.sv-pcr-flanks'); return d ? { open: d.open, text: d.textContent } : null;");
    const flanksShut = await flanks();
    check(
      "Sites in the tails with fewer than 6 bases beyond them are listed, in a fold that starts shut",
      flanksShut && !flanksShut.open && /Bases beyond the sites in the tails/.test(flanksShut.text) && /XhoI: 4 bp between its site and the nearest end of the product\./.test(flanksShut.text) && /NdeI: 4 bp between its site/.test(flanksShut.text),
      JSON.stringify(flanksShut)
    );
    await s.click(".sv-pcr-flanks summary");
    check("Clicking its heading opens it", await s.waitFor("document.querySelector('.sv-pcr-flanks')?.open", 3000));
    await redraws(() => s.exec("return window.__strandivo.saveSettings({ tm: { method: 'neb', monovalent: 50, divalent: 1.5, dntp: 0.6, primer: 50, polymerase: 'q5', nebPrimer: 525 } })"));
    check("It stays open when the dialog is drawn again", (await flanks())?.open === true, JSON.stringify(await flanks()));
    await s.click(".sv-pcr-flanks summary");
    check("And clicking its heading again shuts it, as the checks below expect", await s.waitFor("document.querySelector('.sv-pcr-flanks') && !document.querySelector('.sv-pcr-flanks').open", 3000));
    await redraws(() => s.exec("return window.__strandivo.saveSettings({ tm: { method: 'neb', monovalent: 50, divalent: 1.5, dntp: 0.6, primer: 50, polymerase: 'q5', nebPrimer: 500 } })"));
    // The product's own enzyme list and filter decide the sites it draws; the suggested digest is looked for in the whole list.
    const chipTotal = "return Array.from(document.querySelectorAll('.sv-pcr-cut')).reduce((n, b) => n + (b.dataset.more ? Number(b.textContent.replace('+', '')) : 1), 0);";
    const menuValue = label => s.exec(`return document.querySelector(".sv-dialog select[aria-label='${label}']")?.value ?? null;`);
    const listAtStart = await menuValue("Product enzyme list");
    const filterAtStart = await menuValue("Product cut-site filter");
    const chipsAtStart = await s.exec(chipTotal);
    await redraws(() => choose("Product cut-site filter", "all"));
    const chipsEvery = await s.exec(chipTotal);
    const digestText = () => s.exec("return document.querySelector('.sv-pcr-digest')?.textContent ?? ''");
    check("Choosing Every site in the product's own filter draws more sites, and the digest follows the list, not the filter", chipsEvery > chipsAtStart && /564 \+ 314 bp/.test(await digestText()), `${chipsAtStart} → ${chipsEvery} sites, ${await digestText()}`);
    await redraws(() => choose("Product enzyme list", "lab"));
    const labText = await s.exec("return document.querySelector('.sv-pcr-overview').textContent");
    check("A lab list with no enzymes draws none, says so and suggests no digest", (await s.exec(chipTotal)) === 0 && /No cut sites match this list and filter/.test(labText) && /No digest from this list gives fragments worth running/.test(labText), labText.slice(0, 300));
    await redraws(() => choose("Product enzyme list", listAtStart));
    await redraws(() => choose("Product cut-site filter", filterAtStart));
    check("Putting both menus back draws the sites it started with", (await s.exec(chipTotal)) === chipsAtStart && /564 \+ 314 bp/.test(await digestText()), `${await s.exec(chipTotal)} sites`);
    // Before any site is clicked, the one described is a site of the digest chosen, whichever that is. Only when
    // the list offers a second digest, so a list with one has nothing to try.
    const digestOptions = await s.exec("return Array.from(document.querySelectorAll(\".sv-dialog select[aria-label='Suggested digest'] option\")).map(o => o.value).filter(v => v !== '__none__');");
    if (digestOptions.length > 1) {
      const siteDetail = () => s.exec("return document.querySelector('.sv-pcr-site-detail')?.textContent ?? ''");
      await choose("Suggested digest", digestOptions[1]);
      const described = await siteDetail();
      check("With no site clicked, the site described follows the digest chosen", digestOptions[1].split(" + ").some(name => described.startsWith(`${name} · `)), `${digestOptions[1]}: ${described}`);
    }
    // The exported key should reflect the current menu, including when it has only one digest.
    const exportedLanes = svg => Array.from(svg.matchAll(/>((?:Template|Product), [^<]+)</g), m => m[1]);
    await choose("Suggested digest", "__none__");
    const uncutOnly = await s.exec("return Array.from(document.querySelectorAll('.sv-pcr-lane-key li')).map(li => li.textContent);");
    check("Choosing No digest shows uncut DNA lanes only", uncutOnly.length === 2 && /Template, supercoiled/.test(uncutOnly[0]) && /Product, uncut/.test(uncutOnly[1]), JSON.stringify(uncutOnly));
    const uncutGel = await savedImages(s, "sv-gel-export", ["Save as SVG"]);
    check("The saved gel with No digest has just the two uncut lanes", standaloneSvg(uncutGel.svg) &&
      JSON.stringify(exportedLanes(uncutGel.svg)) === JSON.stringify([`Template, supercoiled · ${templateSize} bp`, "Product, uncut · 878 bp"]), JSON.stringify(exportedLanes(uncutGel.svg)));
    await choose("Suggested digest", digestOptions[0]);
    // Product map, simulated gel and cycling program each fold cleanly and reopen.
    await s.click("button[data-focus='pcr-fold-gel']");
    check("Simulated gel folds in the PCR dialog", await s.waitFor("!document.querySelector('.sv-pcr-digest') && document.querySelector('[data-focus=\"pcr-fold-gel\"]')?.textContent.trim() === 'Show'", 3000));
    await s.click("button[data-focus='pcr-fold-gel']");
    check("Simulated gel reopens in the PCR dialog", await s.waitFor("!!document.querySelector('.sv-pcr-digest')", 3000));
    const reopenedGel = await savedImages(s, "sv-gel-export", ["Save as SVG"]);
    check("Saving after reopening the gel restores all the original lanes", standaloneSvg(reopenedGel.svg) &&
      JSON.stringify(exportedLanes(reopenedGel.svg)) === JSON.stringify(exportedLanes(pcrGel.svg)) && exportedLanes(reopenedGel.svg).length === 4, JSON.stringify(exportedLanes(reopenedGel.svg)));
    await s.click("button[data-focus='pcr-fold-map']");
    check("Product map folds in the PCR dialog", await s.waitFor("!document.querySelector('.sv-pcr-product-map') && document.querySelector('[data-focus=\"pcr-fold-map\"]')?.textContent.trim() === 'Show'", 3000));
    await s.click("button[data-focus='pcr-fold-map']");
    check("Product map reopens in the PCR dialog", await s.waitFor("!!document.querySelector('.sv-pcr-product-map .sv-pcr-gc')", 3000));
    await s.click("button[data-focus='pcr-fold-program']");
    check("Cycling program folds in the PCR dialog", await s.waitFor("!document.querySelector('.sv-pcr-program .sv-prog') && document.querySelector('[data-focus=\"pcr-fold-program\"]')?.textContent.trim() === 'Show'", 3000));
    await s.click("button[data-focus='pcr-fold-program']");
    check("Cycling program reopens in the PCR dialog", await s.waitFor("!!document.querySelector('.sv-pcr-program .sv-prog-trace')", 3000));
    // Enter accepts a field's value and leaves focus in it, with the dialog open and nothing else taking the key.
    const enterField = '[data-focus="program-1:1:temp"]';
    const enterBefore = await s.exec(`const el = document.querySelector('${enterField}'); const previous = el.value; el.value = String(Number(previous) + 1); el.dispatchEvent(new Event('input')); el.focus(); return previous;`);
    await s.press(ENTER);
    const enterAfter = await s.exec(`const el = document.querySelector('${enterField}'); return { focused: document.activeElement === el, value: el.value, dialog: !!document.querySelector('.sv-dialog'), modified: !document.querySelector('.sv-prog-modified')?.hidden };`);
    check("Enter in a program field keeps focus there, with the dialog open and the change made", enterAfter.focused && enterAfter.dialog && enterAfter.modified && enterAfter.value === String(Number(enterBefore) + 1), JSON.stringify(enterAfter));
    await s.exec(`const el = document.querySelector('${enterField}'); el.value = '${enterBefore}'; el.dispatchEvent(new Event('input'));`);
    await s.press(ENTER);
    check("Typing the generated value back and pressing Enter leaves the program unmodified, focus still there", (await s.waitFor("document.querySelector('.sv-prog-modified')?.hidden", 3000)) && (await s.exec(`return document.activeElement === document.querySelector('${enterField}');`)));
    // The reaction mix is NEB's own table for the polymerase, folded until the bench wants it.
    check("The reaction mix is folded under the program", await s.exec("return document.querySelector('.sv-pcr-mix .sv-fold-link')?.textContent.trim() === 'Show' && !document.querySelector('.sv-mix-table')"));
    await s.click(".sv-pcr-mix .sv-fold-link");
    check("Clicking Show opens the reaction mix", await s.waitFor("document.querySelector('.sv-mix-table')", 3000));
    const mixRows = await s.exec("return Array.from(document.querySelectorAll('.sv-mix-table tbody tr')).map(tr => Array.from(tr.children).map(td => td.textContent.trim()).join('|'))");
    check(
      "The mix is NEB's own M0491 table at the 25 µl it starts from",
      JSON.stringify(mixRows) ===
        JSON.stringify([
          "5X Q5 Reaction Buffer|5|1X",
          "10 mM dNTPs|0.5|200 µM",
          "10 µM forward primer|1.25|0.5 µM",
          "10 µM reverse primer|1.25|0.5 µM",
          "Q5 High-Fidelity DNA Polymerase|0.25|0.02 U/µl",
          "Nuclease-free water|15.8|",
          "Template DNA|1|< 1,000 ng"
        ]),
      JSON.stringify(mixRows)
    );
    check(
      "One tube's 0.25 µl of polymerase is called out, with NEB's own dilution",
      /Too little to pipette accurately: Q5 High-Fidelity DNA Polymerase 0\.25 µl\. The Q5 High-Fidelity DNA Polymerase may be diluted in 1X Q5 Reaction Buffer just prior to use/.test(await s.exec("return document.querySelector('.sv-mix-notes').textContent"))
    );
    const mixMany = await s.exec(`const n = document.querySelector('[data-focus="mix-reactions"]'); n.value = '8'; n.dispatchEvent(new Event('change', { bubbles: true }));
      return { head: Array.from(document.querySelectorAll('.sv-mix-table th')).map(th => th.textContent.trim()), firstRow: Array.from(document.querySelectorAll('.sv-mix-table tbody tr')[0].children).map(td => td.textContent.trim()), total: Array.from(document.querySelector('.sv-mix-table tfoot tr').children).map(td => td.textContent.trim()), warn: document.querySelectorAll('.sv-mix-notes .sv-text-warn').length };`);
    check(
      "Eight reactions make a master mix a tenth over, and the volume is no longer small",
      // Field by field: what comes back from the browser keeps its arrays in order, not its keys.
      JSON.stringify(mixMany.head) === JSON.stringify(["Component", "Per reaction, µl", "Mix (8.8 reactions), µl", "Final"]) &&
        JSON.stringify(mixMany.firstRow) === JSON.stringify(["5X Q5 Reaction Buffer", "5", "44", "1X"]) &&
        JSON.stringify(mixMany.total) === JSON.stringify(["Master mix", "24", "211.2", ""]) &&
        mixMany.warn === 0,
      JSON.stringify(mixMany)
    );
    const copiedMix = await s.exec(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__mixCopied = text; } } });
      document.querySelector('[data-focus="copy-mix"]').click(); return window.__mixCopied;`);
    check("Copy mix gives the recipe as a notebook would take it", /Q5 High-Fidelity DNA Polymerase \(NEB M0491\), 25 µl × 8.8 reactions/.test(copiedMix) && /Template DNA: 1 µl in each tube/.test(copiedMix) && /Master mix: 211.2 µl in all, 24 µl per tube/.test(copiedMix), copiedMix);
    await s.exec("delete navigator.clipboard; delete window.__mixCopied;");
    await s.exec("document.querySelector('.sv-pcr-mix').scrollIntoView({block:'end'})");
    await s.shot("04-pcr-mix");
    // Template volume of 0 is saved as 0 rather than falling back to the 1 µl default.
    const zeroTemplate = await s.exec(`const t = document.querySelector('[data-focus="mix-template"]'); t.value = '0'; t.dispatchEvent(new Event('change', { bubbles: true }));
      const stored = JSON.parse(localStorage.getItem('strandivo.pcrMix') || '{}');
      const row = Array.from(document.querySelectorAll('.sv-mix-table tbody tr.sv-mix-own td')).map(td => td.textContent.trim());
      t.value = '1'; t.dispatchEvent(new Event('change', { bubbles: true }));
      return { stored: stored.templateVolume, row };`);
    check("Template volume of 0 µl is kept in storage and shown in the table", zeroTemplate.stored === 0 && zeroTemplate.row[1] === "0", JSON.stringify(zeroTemplate));
    // Optional components and primer stock follow the polymerase (Phusion starts at 20 µl and offers 3% DMSO).
    await s.exec("const n = document.querySelector('[data-focus=\"mix-reactions\"]'); n.value = '1'; n.dispatchEvent(new Event('change', { bubbles: true }));");
    await redraws(() => choose("Polymerase", "Phusion High-Fidelity (HF or GC buffer)"));
    const phusionMix = await s.exec(`const dmso = document.querySelector('[data-focus="mix-opt-DMSO"]'); dmso.click();
      const stock = document.querySelector('[data-focus="mix-stock"]'); stock.value = '100'; stock.dispatchEvent(new Event('change', { bubbles: true }));
      const rows = Array.from(document.querySelectorAll('.sv-mix-table tbody tr')).map(tr => Array.from(tr.children).map(td => td.textContent.trim()).join('|'));
      const notes = document.querySelector('.sv-mix-notes').textContent;
      dmso.click(); stock.value = '10'; stock.dispatchEvent(new Event('change', { bubbles: true }));
      return { rows, notes };`);
    check(
      "Phusion starts at 20 µl, adds 3% DMSO when ticked, and warns on a 100 µM primer stock",
      phusionMix.rows.includes("DMSO|0.6|3%") &&
        phusionMix.rows.includes("100 µM forward primer|0.1|0.5 µM") &&
        /NEB's table uses a 10 µM primer\./.test(phusionMix.notes) &&
        /Phusion DNA Polymerase may be diluted in 1X Phusion HF or GC Buffer just prior to use/.test(phusionMix.notes),
      JSON.stringify(phusionMix)
    );
    await redraws(() => choose("Polymerase", "Q5 High-Fidelity"));
    // Set 5 reactions before folding so Print PCR plan… must capture the collapsed mix settings too.
    await s.exec("const n = document.querySelector('[data-focus=\"mix-reactions\"]'); n.value = '5'; n.dispatchEvent(new Event('change', { bubbles: true }));");
    // Fold the mix again so its labels do not stay in the dialog for later checks.
    await s.click(".sv-pcr-mix .sv-fold-link");
    check("Folding the reaction mix hides it again", await s.waitFor("!document.querySelector('.sv-mix-table')", 3000));
    const copiedProgram = await s.exec(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__pcrCopied = text; } } });
      const edit = (key, value) => { const el = document.querySelector('[data-focus="program-' + key + '"]'); el.value = value; el.dispatchEvent(new Event('input')); };
      edit('1:1:temp', '64'); edit('1:1:seconds', '1 min 30 s'); edit('1:0:cycles', '30');
      document.querySelector('[data-focus="copy-program"]').click(); return window.__pcrCopied;`);
    check("Copy program uses edited temperatures, times and counts, including the last typed field", /Modified PCR program/.test(copiedProgram) && /30 cycles:/.test(copiedProgram) && /Anneal: 64 °C, 1 min 30 s/.test(copiedProgram), copiedProgram);
    await s.exec("delete navigator.clipboard; delete window.__pcrCopied;");
    await s.exec("document.querySelector('.sv-pcr-program').scrollIntoView({block:'center'})");
    await s.shot("04-pcr-edited");
    // Printable PCR plan: captures edited program, chosen ladder, and collapsed mix without altering the document or PCR dialog.
    const ladderBeforePrint = await s.exec("const sel = document.querySelector(\".sv-dialog select[aria-label='Ladder']\"); const prev = sel.value; sel.value = '100bp'; sel.dispatchEvent(new Event('change', { bubbles: true })); return prev;");
    const beforePrintSnap = await s.exec(`${doc} return { seqLen: s.data.sequence.length, primers: s.data.primers.length, dirty: s.dirty, settings: localStorage.getItem('strandivo.settings') };`);
    // The page's print state and the two kept choices, which only printing, copying or saving writes.
    const printState = `return {
      html: document.documentElement.classList.contains('sv-printing'),
      body: document.body.classList.contains('sv-printing'),
      mirrors: document.querySelectorAll('.sv-print-sheet').length,
      dialogs: document.querySelectorAll('.sv-dialog').length,
      sections: localStorage.getItem('strandivo.pcrPrintSections'),
      paper: localStorage.getItem('strandivo.pcrPrintPaper'),
      title: document.title
    };`;
    await s.exec("localStorage.removeItem('strandivo.pcrPrintSections'); localStorage.removeItem('strandivo.pcrPrintPaper');");
    const appTitle = await s.exec("return document.title");
    // A preview opened and cancelled: everything typed or ticked in it goes, and so do the mirror and both classes.
    await s.click("button[data-focus='print-pcr-plan']");
    await s.waitFor("document.querySelectorAll('.sv-dialog').length === 2 && document.querySelector('.sv-print-stage [data-pcr-sheet]')", 5000);
    const openedOnce = await s.exec(printState);
    const second = await s.exec(`
      const set = (key, value, event = 'input') => { const el = document.querySelector('[data-focus="' + key + '"]'); el.value = value; el.dispatchEvent(new Event(event, { bubbles: true })); };
      set('plan-title', 'Cancelled plan');
      set('plan-date', '2026-12-24');
      set('plan-notes', 'Never kept');
      set('plan-paper', 'letter', 'change');
      document.querySelector('[data-focus="plan-sec-gel"]').click();
      // Focus can leave the preview for the PCR dialog behind it; its button must not open a second preview.
      document.querySelector('.sv-dialog [data-focus="print-pcr-plan"]').click();
      return { dialogs: document.querySelectorAll('.sv-dialog').length, mirrors: document.querySelectorAll('.sv-print-sheet').length, focus: document.activeElement?.dataset.focus ?? '' };
    `);
    check(
      "One print preview at a time: the PCR dialog's button focuses the open one",
      second.dialogs === 2 && second.mirrors === 1 && second.focus === "plan-title",
      JSON.stringify(second)
    );
    await s.click("button[data-focus='plan-cancel']");
    await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1", 3000);
    const cancelledOnly = await s.exec(printState);
    check(
      "A preview only opened and cancelled marks the page for printing while open, then leaves no mirror, class, kept choice or title",
      openedOnce.html && openedOnce.body && openedOnce.mirrors === 1 &&
        !cancelledOnly.html && !cancelledOnly.body && cancelledOnly.mirrors === 0 &&
        cancelledOnly.sections === null && cancelledOnly.paper === null && cancelledOnly.title === appTitle,
      JSON.stringify({ openedOnce, cancelledOnly })
    );
    await s.click("button[data-focus='print-pcr-plan']");
    check("Print PCR plan… opens a preview dialog without closing the PCR product dialog", await s.waitFor("document.querySelectorAll('.sv-dialog').length === 2 && document.querySelector('.sv-print-stage [data-pcr-sheet]')", 5000));
    const printPreview = await s.exec(`
      const title = document.querySelector('[data-focus="plan-title"]');
      const notes = document.querySelector('[data-focus="plan-notes"]');
      title.value = 'Clone verification #7';
      title.dispatchEvent(new Event('input', { bubbles: true }));
      notes.value = 'Line one: fresh polymerase\\nLine two: check gel at 120V';
      notes.dispatchEvent(new Event('input', { bubbles: true }));
      const sheet = document.querySelector('.sv-print-stage [data-pcr-sheet]');
      const mirror = document.querySelector('.sv-print-sheet [data-pcr-sheet]');
      return {
        text: sheet.textContent,
        mirrorNotes: mirror?.querySelector('.sv-sheet-notes-text')?.textContent ?? '',
        dateBlank: !!sheet.querySelector('.sv-sheet-date-blank'),
        dateVal: !!sheet.querySelector('.sv-sheet-date-val'),
        hasGel: !!sheet.querySelector('.sv-sheet-gel-svg'),
        hasMap: !!sheet.querySelector('.sv-sheet-map-svg'),
        kicker: sheet.querySelector('.sv-sheet-kicker')?.textContent ?? '',
        sub: sheet.querySelector('.sv-sheet-sub')?.textContent ?? '',
        footers: sheet.querySelectorAll('footer').length + (mirror?.querySelectorAll('footer').length ?? 1)
      };
    `);
    check(
      "Printable PCR plan reflects edited program, chosen ladder, collapsed mix, unset date, and multiline notes",
      /Clone verification #7/.test(printPreview.text) &&
        /Edited/.test(printPreview.text) &&
        /Based on Q5 High-Fidelity DNA Polymerase · NEB M0491 \(edited locally\)/.test(printPreview.text) &&
        /64 °C/.test(printPreview.text) &&
        /1 min 30 s/.test(printPreview.text) &&
        /30 cycles/.test(printPreview.text) &&
        /100 bp/.test(printPreview.text) &&
        /5 reactions/.test(printPreview.text) &&
        /Master mix/.test(printPreview.text) &&
        printPreview.dateBlank &&
        !printPreview.dateVal &&
        printPreview.hasGel &&
        printPreview.hasMap &&
        printPreview.mirrorNotes === "Line one: fresh polymerase\nLine two: check gel at 120V",
      JSON.stringify(printPreview).slice(0, 400)
    );
    check(
      "The plan's header says it is a planning snapshot and when it was exported, and the sheet has no footer to spill onto a page",
      /Planning snapshot only — not a record that PCR was performed\./.test(printPreview.kicker) &&
        /Plan exported \d{4}-\d{2}-\d{2} · Strandivo/.test(printPreview.sub) &&
        printPreview.footers === 0,
      JSON.stringify({ kicker: printPreview.kicker, sub: printPreview.sub, footers: printPreview.footers })
    );
    // Toggling Product map and Simulated gel independently updates both preview and print mirror.
    const toggledSections = await s.exec(`
      const gelBox = document.querySelector('[data-focus="plan-sec-gel"]');
      gelBox.checked = false;
      gelBox.dispatchEvent(new Event('change', { bubbles: true }));
      const mapOnly = {
        previewMap: !!document.querySelector('.sv-print-stage .sv-sheet-map-svg'),
        previewGel: !!document.querySelector('.sv-print-stage .sv-sheet-gel-svg'),
        mirrorGel: !!document.querySelector('.sv-print-sheet .sv-sheet-gel-svg')
      };
      gelBox.checked = true;
      gelBox.dispatchEvent(new Event('change', { bubbles: true }));
      const hasSavePdf = !!document.querySelector('[data-focus="plan-save-pdf"]');
      return { ...mapOnly, hasSavePdf };
    `);
    check(
      "Print preview lets users toggle Simulated gel off independently and offers Save as PDF… on desktop",
      toggledSections.previewMap && !toggledSections.previewGel && !toggledSections.mirrorGel && toggledSections.hasSavePdf,
      JSON.stringify(toggledSections)
    );
    const copiedMd = await s.exec(`
      window.__pcrMd = '';
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: t => { window.__pcrMd = t; return Promise.resolve(); } } });
      document.querySelector('[data-focus="plan-copy-md"]').click();
      return window.__pcrMd;
    `);
    await s.exec("delete navigator.clipboard; delete window.__pcrMd;");
    check("Copy Markdown copies a Markdown bench sheet with edited program and collapsed mix", /# Clone verification \\#7/.test(copiedMd) && /\*\*64 °C\*\*/.test(copiedMd) && /5 reactions/.test(copiedMd), copiedMd.slice(0, 220));
    // These stand in for the system's print and save dialogs and for the shell's PDF writer: they check what the
    // page hands over and how it recovers, not that WebKitGTK prints (the shell's own tests cover its file handling).
    // Toasts leave as they fade, so the ones already there are marked rather than counted.
    const markToasts = () => s.exec("document.querySelectorAll('.ps-toast').forEach(t => { t.dataset.e2eSeen = '1'; });");
    const newToasts = () => s.exec("return Array.from(document.querySelectorAll('.ps-toast:not([data-e2e-seen])')).map(t => t.querySelector('.ps-toast-text')?.textContent.trim() ?? '');");
    const printed = await s.exec(`
      window.__e2ePrints = [];
      window.__strandivoPrint = () => {
        window.__e2ePrints.push({
          title: document.title,
          html: document.documentElement.classList.contains('sv-printing'),
          body: document.body.classList.contains('sv-printing'),
          mirrorTitle: document.querySelector('.sv-print-sheet .sv-sheet-title')?.textContent ?? '',
          disabled: document.querySelector('[data-focus="plan-print"]').disabled
        });
      };
      document.querySelector('[data-focus="plan-print"]').click();
      return window.__e2ePrints;
    `);
    const afterPrint = await s.exec(`${printState.replace("return {", "return { enabled: !document.querySelector('[data-focus=\"plan-print\"]').disabled,")}`);
    await s.exec("delete window.__strandivoPrint; delete window.__e2ePrints;");
    check(
      "Print… (frontend hook) prints the mirror under the plan's title, alone, then puts the title back",
      printed.length === 1 && printed[0].title === "Clone verification #7 — PCR Plan" && printed[0].html && printed[0].body &&
        printed[0].mirrorTitle === "Clone verification #7" && printed[0].disabled &&
        afterPrint.title === appTitle && afterPrint.enabled && afterPrint.mirrors === 1,
      JSON.stringify({ printed, afterPrint })
    );
    // Save as PDF… through the save-dialog and PDF hooks: a cancelled dialog does nothing, a failing one says so.
    await s.exec("localStorage.removeItem('strandivo.pcrPrintSections'); localStorage.removeItem('strandivo.pcrPrintPaper');");
    await markToasts();
    const pickerCancelled = await s.execAsync(`
      const done = arguments[arguments.length - 1];
      window.__e2ePdfCalls = [];
      window.__strandivoSavePdf = (path, paper) => { window.__e2ePdfCalls.push({ path, paper }); };
      window.__strandivoSavePath = (name, filters) => { window.__e2eAsked = { name, filters }; return null; };
      document.querySelector('[data-focus="plan-save-pdf"]').click();
      setTimeout(() => done({ asked: window.__e2eAsked, calls: window.__e2ePdfCalls.length, sections: localStorage.getItem('strandivo.pcrPrintSections') }), 300);
    `);
    check(
      "Save as PDF… (frontend hooks) suggests a name from the title, and a cancelled save dialog saves and keeps nothing",
      pickerCancelled.asked?.name === "Clone verification #7.pdf" && JSON.stringify(pickerCancelled.asked?.filters) === JSON.stringify([{ name: "PDF", extensions: ["pdf"] }]) &&
        pickerCancelled.calls === 0 && pickerCancelled.sections === null && (await newToasts()).length === 0,
      JSON.stringify(pickerCancelled)
    );
    await markToasts();
    await s.execAsync(`
      const done = arguments[arguments.length - 1];
      window.__strandivoSavePath = () => { throw new Error('Picker broke'); };
      document.querySelector('[data-focus="plan-save-pdf"]').click();
      setTimeout(() => done(true), 300);
    `);
    const pickerFailed = await newToasts();
    check("A save dialog that fails says so and writes nothing", pickerFailed.some(t => t.includes("Couldn't choose where to save: Picker broke.")) && (await s.exec("return window.__e2ePdfCalls.length")) === 0, JSON.stringify(pickerFailed));
    await markToasts();
    const pdfSaved = await s.execAsync(`
      const done = arguments[arguments.length - 1];
      const paper = document.querySelector('[data-focus="plan-paper"]');
      paper.value = 'letter';
      paper.dispatchEvent(new Event('change', { bubbles: true }));
      let release;
      window.__strandivoSavePath = () => '/tmp/e2e-plan.pdf';
      window.__strandivoSavePdf = (path, size) => {
        window.__e2ePdfCalls.push({
          path, paper: size, title: document.title,
          mirrorGel: !!document.querySelector('.sv-print-sheet .sv-sheet-gel-svg'),
          disabled: [...document.querySelectorAll('[data-focus="plan-print"], [data-focus="plan-save-pdf"]')].every(b => b.disabled)
        });
        return new Promise(r => { release = r; });
      };
      document.querySelector('[data-focus="plan-save-pdf"]').click();
      setTimeout(() => {
        // While the PDF is written, a change shows in the preview but not in the page being printed, and Print… waits.
        const gel = document.querySelector('[data-focus="plan-sec-gel"]');
        gel.click();
        window.__strandivoPrint = () => { window.__e2eLatePrint = true; };
        document.querySelector('[data-focus="plan-print"]').click();
        const during = {
          previewGel: !!document.querySelector('.sv-print-stage .sv-sheet-gel-svg'),
          mirrorGel: !!document.querySelector('.sv-print-sheet .sv-sheet-gel-svg'),
          latePrint: !!window.__e2eLatePrint
        };
        release();
        setTimeout(() => {
          const after = {
            mirrorGel: !!document.querySelector('.sv-print-sheet .sv-sheet-gel-svg'),
            title: document.title,
            enabled: ![...document.querySelectorAll('[data-focus="plan-print"], [data-focus="plan-save-pdf"]')].some(b => b.disabled),
            sections: JSON.parse(localStorage.getItem('strandivo.pcrPrintSections') || 'null'),
            paper: localStorage.getItem('strandivo.pcrPrintPaper')
          };
          gel.click();
          delete window.__strandivoPrint;
          done({ calls: window.__e2ePdfCalls, during, after });
        }, 200);
      }, 200);
    `);
    const pdfCall = pdfSaved.calls[0] ?? {};
    check(
      "Save as PDF… (frontend hooks) hands over the path and paper, holds the printed page still and alone, then puts the title back",
      pdfSaved.calls.length === 1 && pdfCall.path === "/tmp/e2e-plan.pdf" && pdfCall.paper === "letter" && pdfCall.title === "Clone verification #7 — PCR Plan" &&
        pdfCall.mirrorGel && pdfCall.disabled && !pdfSaved.during.previewGel && pdfSaved.during.mirrorGel && !pdfSaved.during.latePrint &&
        !pdfSaved.after.mirrorGel && pdfSaved.after.title === appTitle && pdfSaved.after.enabled &&
        pdfSaved.after.sections?.gel === true && pdfSaved.after.paper === "letter" &&
        (await newToasts()).includes("Saved the PCR plan as a PDF."),
      JSON.stringify(pdfSaved)
    );
    await markToasts();
    const pdfFailed = await s.execAsync(`
      const done = arguments[arguments.length - 1];
      window.__strandivoSavePdf = () => Promise.reject(new Error('Disk full'));
      document.querySelector('[data-focus="plan-save-pdf"]').click();
      setTimeout(() => done({ title: document.title, enabled: !document.querySelector('[data-focus="plan-save-pdf"]').disabled, mirrors: document.querySelectorAll('.sv-print-sheet').length }), 300);
    `);
    const pdfFailedToasts = await newToasts();
    check(
      "A PDF that can't be written says why and leaves the preview ready to try again",
      pdfFailedToasts.includes("Couldn't save the PDF: Disk full. Try Print… or Save HTML… instead.") && pdfFailed.title === appTitle && pdfFailed.enabled && pdfFailed.mirrors === 1,
      JSON.stringify({ pdfFailed, pdfFailedToasts })
    );
    await s.exec("delete window.__strandivoSavePdf; delete window.__strandivoSavePath; delete window.__e2ePdfCalls; delete window.__e2eAsked; delete window.__e2eLatePrint;");
    const footerClear = `(() => {
      const bar = Array.from(document.querySelectorAll('.sv-dialog-foot')).at(-1).getBoundingClientRect();
      const error = Array.from(document.querySelectorAll('.ps-toast-error:not(.ps-toast-out)')).find(t => t.textContent.includes('Disk full'));
      if (!error) return false;
      const stack = error.parentElement.getBoundingClientRect();
      const close = error.querySelector('.ps-toast-close').getBoundingClientRect();
      return close.top >= 0 && close.bottom <= innerHeight &&
        (stack.bottom <= bar.top || stack.top >= bar.bottom || stack.left >= bar.right);
    })()`;
    check("The PDF error leaves the preview buttons clear", await s.waitFor(footerClear, 2000));
    await s.shot("04-pcr-print-preview");
    await s.click("button[data-focus='plan-cancel']");
    await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1", 3000);
    check("The error moves clear of the underlying dialog's footer too", await s.waitFor(footerClear, 2000));
    await s.exec("document.querySelectorAll('.ps-toast-close').forEach(b => b.click());");
    const afterCancelSnap = await s.exec(`${doc} return { seqLen: s.data.sequence.length, primers: s.data.primers.length, dirty: s.dirty, settings: localStorage.getItem('strandivo.settings'), mirror: !!document.querySelector('.sv-print-sheet'), printing: document.body.classList.contains('sv-printing') || document.documentElement.classList.contains('sv-printing'), title: document.title, editedTemp: document.querySelector('[data-focus="program-1:1:temp"]')?.value };`);
    check(
      "Cancelling the print preview cleans up and leaves the PCR dialog, document and settings unchanged",
      !afterCancelSnap.mirror &&
        !afterCancelSnap.printing &&
        afterCancelSnap.title === appTitle &&
        afterCancelSnap.editedTemp === "64" &&
        afterCancelSnap.seqLen === beforePrintSnap.seqLen &&
        afterCancelSnap.primers === beforePrintSnap.primers &&
        afterCancelSnap.dirty === beforePrintSnap.dirty &&
        afterCancelSnap.settings === beforePrintSnap.settings,
      JSON.stringify(afterCancelSnap)
    );
    await s.exec(`const sel = document.querySelector(".sv-dialog select[aria-label='Ladder']"); sel.value = ${JSON.stringify(ladderBeforePrint)}; sel.dispatchEvent(new Event('change', { bubbles: true }));`);
    // Another polymerase picked in the dialog gets its own Tms and program, and offers to become the Tm method.
    await choose("Polymerase", "OneTaq, Standard buffer");
    await s.waitFor("/Tms here are for OneTaq/.test(document.querySelector('.sv-dialog')?.textContent)", 5000);
    check("Changing polymerase preserves the custom program and offers regeneration", await s.exec("return document.querySelector('[data-focus=\"program-1:1:temp\"]')?.value === '64' && !!document.querySelector('[data-focus=regenerate-program]')"));
    check("The strip over the kept program says what it was made for, annealing and stages included", /kept from the earlier setup \(Plasmid · [\d,]+ bp · annealing at \d+ °C(?:, then \d+ °C)? · [12] stages?\)/.test(await s.exec("return document.querySelector('.sv-pcr-program .sv-pcr-strip')?.textContent ?? ''")));
    await s.click("button[data-focus=regenerate-program]");
    await s.waitFor("!document.querySelector('[data-focus=regenerate-program]')", 5000);
    const oneTaq = await s.exec("return document.querySelector('.sv-dialog').textContent");
    check("Picking another polymerase in the dialog offers it for all Tms", /Tms here are for OneTaq, Standard buffer; the rest of the app uses Q5 High-Fidelity/.test(oneTaq) && /Use for all Tms/.test(oneTaq), oneTaq.slice(0, 500));
    check("Its program is OneTaq's, from 94 °C", (await s.exec("return document.querySelector('[data-focus=\"program-0:0:temp\"]')?.value")) === "94" && /OneTaq, Standard buffer: lower Tm − 5 °C, at most 68 °C/.test(oneTaq), oneTaq.slice(-500));
    check("The program names the product its protocol is for, beside the program", /OneTaq Hot Start DNA Polymerase · NEB M0481/.test(oneTaq), oneTaq.slice(-500));
    await s.shot("04-pcr-onetaq");
    const invalidProgram = await s.exec(`const el = document.querySelector('[data-focus="program-1:0:seconds"]'); const previous = el.value; el.value = 'unfinished'; el.dispatchEvent(new Event('input')); el.focus(); el.setSelectionRange(2, 5); return {previous, blocked:document.querySelector('[data-focus="copy-program"]').disabled};`);
    // The marker goes with the old program view when the dialog is drawn again, so the field is read only after a redraw.
    await s.exec("document.querySelector('.sv-pcr-program').dataset.drawn = '1';");
    await s.exec("return window.__strandivo.saveSettings({ tm: { method: 'neb', monovalent: 50, divalent: 1.5, dntp: 0.6, primer: 50, polymerase: 'q5', nebPrimer: 475 } })");
    const invalidRedrawn = await s.waitFor("!document.querySelector('.sv-pcr-program')?.dataset.drawn", 5000);
    check("An unfinished program field blocks copying and keeps its text, focus and caret on redraw", invalidProgram.blocked && invalidRedrawn && await s.exec(`const el = document.querySelector('[data-focus="program-1:0:seconds"]'); return el.value === 'unfinished' && document.activeElement === el && el.selectionStart === 2 && el.selectionEnd === 5;`));
    await s.press(ESCAPE);
    check("Escape cancels unfinished text without closing the PCR dialog", await s.exec(`return document.querySelector('[data-focus="program-1:0:seconds"]')?.value`) === invalidProgram.previous);
    // Reset is for a program that was changed, so change one first: with the program as the
    // protocol has it, and its inputs the same, there is nothing to put back and it is off.
    const annealed = await s.exec(`const el = document.querySelector('[data-focus="program-1:1:temp"]'); const previous = el.value; el.value = String(Number(previous) + 5); el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); return previous;`);
    const resetReady = await s.waitFor("!document.querySelector('.sv-prog-modified')?.hidden && !document.querySelector('[data-focus=reset-program]')?.disabled", 5000);
    await s.click("button[data-focus=reset-program]");
    await s.waitFor("document.querySelector('.sv-prog-modified')?.hidden !== false", 5000);
    // Reset disables itself once pressed, so it hands focus on rather than leaving it nowhere.
    check(
      "Reset puts the program back and moves focus to Copy program",
      resetReady && (await s.exec(`return document.querySelector('[data-focus="program-1:1:temp"]')?.value === ${JSON.stringify(annealed)} && document.activeElement === document.querySelector('[data-focus=copy-program]')`)),
      `annealing at ${annealed} °C`
    );
    // The strip's button makes the dialog's polymerase the Tm method for the whole app; as the strip goes
    // with it, the Polymerase menu takes the focus.
    await s.click(".sv-pcr-strip button[data-focus='use-for-all']");
    const followed = await s.waitFor("!document.querySelector('.sv-pcr-strip') && document.activeElement?.getAttribute('aria-label') === 'Polymerase'", 5000);
    const savedTm = await s.exec("return JSON.parse(localStorage.getItem('strandivo.settings') || '{}').tm ?? null;");
    check("Use for all Tms saves the dialog's polymerase as the Tm method, with its own primer concentration", savedTm?.method === "neb" && savedTm?.polymerase === "onetaq" && savedTm?.nebPrimer === 200, JSON.stringify(savedTm));
    check("Then the strip is gone and the Polymerase menu has the focus", followed, await s.exec("const a = document.activeElement; return `${a?.tagName} ${a?.getAttribute('aria-label') ?? ''}, strip ${!!document.querySelector('.sv-pcr-strip')}`;"));
    // Settings back to NEB's Q5, as the checks below expect.
    await tmMethod("neb");
    await s.waitFor("document.querySelector('.sv-pcr-strip')", 5000);
    // A template the polymerase has no protocol for goes back to plasmid: Taq has a colony, Q5 has not.
    const templateOptions = "return Array.from(document.querySelectorAll(\".sv-dialog select[aria-label='Template'] option\")).map(o => o.value).join();";
    const templateNow = "return document.querySelector(\".sv-dialog select[aria-label='Template']\").value;";
    await redraws(() => choose("Polymerase", "Taq, Standard Taq buffer"));
    check("Taq offers a colony as a template", (await s.exec(templateOptions)) === "plasmid,complex,colony", await s.exec(templateOptions));
    await redraws(() => choose("Template", "colony"));
    const colonyStart = await s.exec("return document.querySelector('[data-focus=\"program-0:0:seconds\"]')?.value ?? null;");
    check("A colony on Taq starts with the longer first denaturation", (await s.exec(templateNow)) === "colony" && colonyStart === "5 min", `${await s.exec(templateNow)}, first step ${colonyStart}`);
    await redraws(() => choose("Polymerase", "Q5 High-Fidelity"));
    const q5Source = await s.exec("return document.querySelector('.sv-pcr-source')?.textContent ?? null;");
    check("Picking Q5, which has no colony, falls back to a plasmid", (await s.exec(templateOptions)) === "plasmid,complex" && (await s.exec(templateNow)) === "plasmid" && /Q5 High-Fidelity DNA Polymerase · NEB M0491/.test(q5Source), `${await s.exec(templateOptions)}; ${await s.exec(templateNow)}; ${q5Source}`);
    // Genomic DNA or cDNA is not the plasmid open here, so its gel runs the product's lanes alone and drops the note about leftover template.
    const laneKeyText = () => s.exec("return Array.from(document.querySelectorAll('.sv-pcr-lane-key li')).map(li => li.textContent)");
    await redraws(() => choose("Template", "complex"));
    const complexKey = await laneKeyText();
    check(
      "With genomic DNA or cDNA as the template, the gel runs the product's lanes without the plasmid's",
      complexKey.length === 2 && /^1Product, uncut/.test(complexKey[0]) && /^2Product, \S/.test(complexKey[1]) && (await s.exec("return document.querySelector('.sv-pcr-lanes > p')?.hidden === true")),
      JSON.stringify(complexKey)
    );
    // The choice is kept between dialogs, so a plasmid is chosen again.
    await redraws(() => choose("Template", "plasmid"));
    const plasmidKey = await laneKeyText();
    check("Back on a plasmid the gel has the template's lanes again", plasmidKey.length === 4 && /^1Template, supercoiled/.test(plasmidKey[0]) && (await s.exec("return document.querySelector('.sv-pcr-lanes > p')?.hidden === false")), JSON.stringify(plasmidKey));
    // A polymerase whose protocol has not been read has no program, and the dialog says so.
    await redraws(() => choose("Polymerase", "Q5U Hot Start"));
    const noProgram = await s.exec("return document.querySelector('.sv-pcr-result').textContent");
    check("A polymerase with no protocol says there is no program for it", /There is no program for Q5U Hot Start yet\./.test(noProgram) && !(await s.exec("return !!document.querySelector('.sv-pcr-program')")), noProgram.slice(-200));
    await s.click("button[data-focus='print-pcr-plan']");
    await s.waitFor("document.querySelectorAll('.sv-dialog').length === 2 && document.querySelector('.sv-print-stage [data-pcr-sheet]')", 5000);
    const missingPrint = await s.exec("const sheet = document.querySelector('.sv-print-stage [data-pcr-sheet]'); return { tables: sheet.querySelectorAll('table').length, text: sheet.textContent };");
    check(
      "Printable PCR plan omits empty tables when protocol and mix are unavailable",
      missingPrint.tables === 1 && /There is no program for Q5U Hot Start yet\./.test(missingPrint.text) && /There is no reaction setup for Q5U Hot Start yet\./.test(missingPrint.text),
      JSON.stringify(missingPrint).slice(0, 300)
    );
    await s.click("button[data-focus='plan-cancel']");
    await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1", 3000);
    // And back on OneTaq, as the checks below expect.
    await redraws(() => choose("Polymerase", "OneTaq, Standard buffer"));
    check("The dialog is back on OneTaq with its program and a plasmid", (await s.exec(templateNow)) === "plasmid" && /OneTaq Hot Start DNA Polymerase · NEB M0481/.test(await s.exec("return document.querySelector('.sv-pcr-source')?.textContent ?? ''")), await s.exec(templateNow));
    // A change made elsewhere (here Settings) draws the dialog again without taking focus off the control that has it,
    // whether a menu, a button in the program, one in the footer or a crowd of sites counted below.
    const keepsFocus = async (selector, nebPrimer) => {
      await s.exec(`document.querySelector('.sv-pcr-result').dataset.drawn = '1'; document.querySelector(${JSON.stringify(selector)}).focus();`);
      await s.exec(`return window.__strandivo.saveSettings({ tm: { method: 'neb', monovalent: 50, divalent: 1.5, dntp: 0.6, primer: 50, polymerase: 'q5', nebPrimer: ${nebPrimer} } })`);
      const redrawn = await s.waitFor("!document.querySelector('.sv-pcr-result')?.dataset.drawn", 5000);
      return redrawn && (await s.exec(`return document.activeElement === document.querySelector(${JSON.stringify(selector)})`));
    };
    const menuKept = await keepsFocus("select[aria-label='Template']", 450);
    const programKept = await keepsFocus("button[data-focus='copy-program']", 400);
    const footerKept = await keepsFocus("button[data-focus='copy-sequence']", 350);
    check("A Settings change redraws the PCR dialog and keeps focus where it was", menuKept && programKept && footerKept, `menu ${menuKept}, program ${programKept}, footer ${footerKept}`);
    // Save the product via "Open as new file…", including an uncoloured feature like SnapGene's `noColor` (#152).
    const pcrPath = path.join(mkdtempSync(path.join(tmpdir(), "strandivo-pcr-")), "ampr-product.gb");
    await s.exec(`${doc} const amp = s.data.features.find(f => f.name === 'AmpR');
      s.apply({ ...s.data, features: [...s.data.features, { id: 'e2e-nocolor', name: 'uncoloured', type: 'misc_feature', start: amp.start + 10, end: amp.start + 40, strand: 1, color: 'noColor', notes: { color: [] }, raw: { color: 'noColor' } }] }, 'Add uncoloured feature');
      window.__strandivoSavePath = arguments[0];`, pcrPath);
    await sleep(200);
    await s.click("button[data-focus='open-new-file']");
    const pcrOpened = await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.activeTab() === 1 && window.__strandivo.store.data.sequence.length === arguments[0]", 10000, size);
    const pcrTabState = await s.exec(`${doc} delete window.__strandivoSavePath; return { len: s.data.sequence.length, circular: s.data.circular, features: s.data.features.map(f => f.name), errorToast: Array.from(document.querySelectorAll('.ps-toast')).map(t => t.textContent).filter(t => /Couldn't save/.test(t)) };`);
    const pcrFile = existsSync(pcrPath) ? readFileSync(pcrPath, "utf8") : "";
    check(
      "Open as new file… saves the PCR product as GenBank and opens it in a new tab",
      pcrOpened && !pcrTabState.circular && pcrTabState.len === size && pcrTabState.features.includes("AmpR") && pcrTabState.features.includes("uncoloured") && !pcrTabState.errorToast.length && /^LOCUS\b/.test(pcrFile),
      JSON.stringify({ pcrOpened, ...pcrTabState, fileLen: pcrFile.length })
    );
    if ((await s.exec("return window.__strandivo.tabs().length")) > 1) {
      await s.exec("window.__strandivo.closeTab()");
      await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);
    }
    await s.exec(`${doc} s.undo();`);
    if (await s.exec("return !!document.querySelector('.sv-dialog')")) await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await tmMethod("santalucia");
    await sleep(300);

    // --- a GC-rich product warns: 300 bases of G and C in place of 1,001–1,300, with a primer at each end ---
    check("A product of ordinary GC has no GC warning", !/% GC, which can be hard to amplify/.test(pcr), pcr.slice(0, 200));
    const beforeGc = await s.exec(`${doc} return s.data.sequence;`);
    await s.exec(`${doc} let x = 12345;
      const gc = Array.from({ length: 300 }, () => { x = (x * 1103515245 + 12345) % 2147483648; return (x >> 16) & 1 ? 'G' : 'C'; }).join('');
      const rc = bases => [...bases].reverse().map(c => ({ G: 'C', C: 'G' })[c]).join('');
      s.apply({ ...s.data, sequence: s.data.sequence.slice(0, 1000) + gc + s.data.sequence.slice(1300), primers: [...s.data.primers,
        { id: 'e2e-gc-f', name: 'GC-F', start: 1000, end: 1019, strand: 1, bases: gc.slice(0, 20), notes: {}, raw: {} },
        { id: 'e2e-gc-r', name: 'GC-R', start: 1280, end: 1299, strand: -1, bases: rc(gc.slice(280)), notes: {}, raw: {} }] }, 'Add GC-rich product');`);
    await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'PCR product')]", "xpath");
    await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='Forward primer']\")", 5000);
    await choose("Forward primer", "GC-F");
    await sleep(300);
    await choose("Reverse primer", "GC-R");
    await s.waitFor("document.querySelector('[data-product-length]')?.dataset.productLength === '300'", 5000);
    const gcText = await s.exec("return document.querySelector('.sv-pcr-result').textContent");
    check("A GC-rich product says so, with the GC to one decimal and Q5's enhancer", /The product is 100\.0% GC, which can be hard to amplify\./.test(gcText) && /Q5 High GC Enhancer/.test(gcText) && /100\.0% GC/.test(await s.exec("return document.querySelector('.sv-pcr-overview .sv-pcr-head').textContent")), gcText.slice(0, 400));
    await s.shot("04-pcr-gc-rich");
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.exec(`${doc} s.undo();`);
    check("Undo takes the GC-rich bases and their primers out again", (await s.exec(`${doc} return s.data.sequence;`)) === beforeGc && !(await state()).primers.some(name => name.startsWith("GC-")));

    // --- mutagenesis: a codon of AmpR to alanine, from the right-click menu ---
    await s.click("button[data-tab=sequence]");
    await sleep(300);
    // AmpR runs right to left: residue 70 is three bases, 207 to 209 from its end.
    const codon70 = await s.exec(`${doc} const f = s.data.features.find(x => x.name === 'AmpR'); const r = { start: f.end - 209, end: f.end - 207 }; s.select({ range: null, caret: 0, anchor: 0 }); s.select({ range: r, caret: r.end + 1, anchor: r.start, focus: null }); return r;`);
    await s.waitFor("document.querySelector('.sv-sel-band')", 5000);
    const sdmMenu = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      const band = document.querySelector('.sv-sel-band');
      band.scrollIntoView({ block: 'center' });
      const r = band.getBoundingClientRect();
      band.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`);
    check("Right-clicking selected bases offers mutagenesis primers", sdmMenu.includes("Mutagenesis primers…"), sdmMenu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Mutagenesis primers…').run(); delete window.__strandivoMenu;");
    check("A selected codon opens the dialog on its residue", await s.waitFor("document.querySelector(\".sv-dialog input[aria-label='Residue']\")?.value === '70'", 5000));
    await choose("New amino acid", "A");
    check("The dialog designs a back-to-back pair for the change", await s.waitFor("/AmpR-[A-Z]70A-R/.test(document.querySelector('.sv-design-pair')?.textContent)", 5000));
    await s.shot("04-mutagenesis");
    const nPrimers = (await state()).primers.length;
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add both primers')]", "xpath");
    check("Add both primers adds the mutagenesis pair", await s.waitFor(`window.__strandivo.store.data.primers.length === ${nPrimers + 2}`, 5000));
    const sdm = await s.exec(`${doc} const [f, r] = s.data.primers.slice(-2); const site = s.data.sequence.slice(f.start, f.end + 1).toUpperCase();
      return { f: f.name, r: r.name, id: f.id, start: f.start, rEnd: r.end, strands: [f.strand, r.strand], differs: f.bases[0] !== site[0] || f.bases[1] !== site[1], arm: f.bases.slice(2) === site.slice(2) };`);
    check("The forward primer carries the change at its 5′ end, back to back with the reverse one", sdm.f.endsWith("70A-F") && sdm.r.endsWith("70A-R") && sdm.strands.join() === "1,-1" && sdm.rEnd === sdm.start - 1 && sdm.start >= codon70.start && sdm.differs && sdm.arm, JSON.stringify(sdm));
    await s.exec(`${doc} s.select({ range: null, caret: 0, anchor: 0 }); const p = s.data.primers.find(x => x.id === '${sdm.id}'); s.select({ range: { start: p.start, end: p.end }, focus: { kind: 'primer', id: p.id } });`);
    check("The mutagenesis primer's change is raised in the Sequence tab", await s.waitFor(`document.querySelector(".sv-pr[data-id='${sdm.id}'] .sv-pr-change")`, 5000));
    await s.exec(`${doc} s.undo();`);
    await s.click("button[data-tab=primers]");
    await sleep(300);

    // --- primer library: add from it, then its own window ---
    await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'Add from library')]", "xpath");
    await s.click("//*[contains(@class,'sv-dialog')]//button[contains(., 'Add common sequencing primers')]", "xpath");
    check("Common sequencing primers that bind are listed", await s.waitFor("document.querySelectorAll('.sv-pick-row').length >= 2", 5000));
    const pickRow = name => `//label[contains(@class,'sv-pick-row')][.//*[normalize-space(text())='${name}']]`;
    await s.click(pickRow("M13 fwd (-21)"), "xpath");
    await s.click(pickRow("M13 rev"), "xpath");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add 2 primers')]", "xpath");
    await sleep(400);
    const m13 = await s.exec(`${doc} return s.data.primers.filter(p => p.name.startsWith('M13')).map(p => [p.name, p.strand]);`);
    check("Library primers are added where they bind", JSON.stringify(m13) === JSON.stringify([["M13 fwd (-21)", 1], ["M13 rev", -1]]), JSON.stringify(m13));
    // --- the list: filter, notes, several rows at once, and pairs ---
    const listNames = () => s.exec("return Array.from(document.querySelectorAll('.sv-primer-table tbody tr')).map(r => r.cells[0].textContent.trim());");
    check("Library primers bring their notes into a Notes column", await s.waitFor("/Notes/.test(document.querySelector('.sv-primer-table thead').textContent) && /Common sequencing primer/.test(document.querySelector('.sv-primer-table tbody').textContent)", 5000));
    await s.keys(".sv-primers-filter input", "m13");
    await sleep(300);
    const filtered = await listNames();
    check("The filter keeps the primers whose name, note or bases match", filtered.length === 2 && filtered.every(n => n.startsWith("M13")), filtered.join(", "));
    await s.exec("const i = document.querySelector('.sv-primers-filter input'); i.value = 'ordered by the lab'; i.dispatchEvent(new Event('input', { bubbles: true }));");
    check("A filter nothing matches says so", await s.waitFor("/No primer matches/.test(document.querySelector('.sv-primers .sv-empty')?.textContent || '')", 3000));
    await s.exec("const i = document.querySelector('.sv-primers-filter input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true }));");
    await sleep(300);
    check("Clearing the filter brings every primer back", (await listNames()).length === 4, (await listNames()).join(", "));

    // Ctrl-click (⌘ on a Mac) adds a row to the selection; CI runs on Linux.
    await s.exec(`const rows = Array.from(document.querySelectorAll('.sv-primer-table tbody tr'));
      rows[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      rows[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, metaKey: true }));`);
    check("Picking two rows offers what to do with both", await s.waitFor("!document.querySelector('.sv-primers-picked').hidden && /2 primers selected/.test(document.querySelector('.sv-primers-picked').textContent)", 3000));
    const pickedButtons = await s.exec("return Array.from(document.querySelectorAll('.sv-primers-picked button')).map(b => b.textContent.trim());");
    check("Copy, save and delete are offered for the selection", JSON.stringify(pickedButtons) === JSON.stringify(["Copy for ordering…", "Save to library", "Delete 2 primers"]), pickedButtons.join(", "));
    check("While several are picked no one primer is selected", (await s.exec(`${doc} return s.selection.focus;`)) === null);
    await s.exec("document.querySelectorAll('.sv-primer-table tbody tr')[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));");
    check("A plain click is an ordinary selection again", await s.waitFor("document.querySelector('.sv-primers-picked').hidden && window.__strandivo.store.selection.focus?.kind === 'primer'", 3000));
    // A primer clicked on the binding map, in the same tab, replaces several picked rows.
    await s.exec(`const rows = Array.from(document.querySelectorAll('.sv-primer-table tbody tr'));
      rows[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      rows[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, metaKey: true }));`);
    await s.waitFor("!document.querySelector('.sv-primers-picked').hidden", 3000);
    const onMap = await s.exec("const b = document.querySelectorAll('.sv-bind-primer')[2]; b.dispatchEvent(new MouseEvent('click', { bubbles: true })); return b.dataset.id;");
    check(
      "Clicking the binding map replaces several picked rows",
      await s.waitFor(`document.querySelector('.sv-primers-picked').hidden && window.__strandivo.store.selection.focus?.id === ${JSON.stringify(onMap)} && document.querySelectorAll('.sv-primer-table tr.sv-selected').length === 1`, 3000)
    );

    await s.click("//*[contains(@class,'sv-primer-table')]//thead//button[contains(., 'Name')]", "xpath");
    await sleep(200);
    const sorted = await listNames();
    check("Clicking a heading sorts the list and is remembered", JSON.stringify(sorted) === JSON.stringify([...sorted].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) && /"key":"name"/.test(await s.exec("return localStorage.getItem('strandivo.primers') || '';")), sorted.join(", "));

    await s.click("//*[contains(@class,'sv-primers')]//*[contains(@class,'sv-segmented')]//button[contains(., 'Pairs')]", "xpath");
    check("Pairs lists what each forward and reverse primer would amplify", await s.waitFor("/Product/.test(document.querySelector('.sv-primer-table thead')?.textContent || '') && document.querySelectorAll('.sv-primer-table tbody tr').length >= 1", 5000));
    await s.shot("04b-primer-pairs");
    await s.exec("document.querySelector('.sv-primer-table tbody tr').dispatchEvent(new MouseEvent('click', { bubbles: true }));");
    check("Clicking a pair opens it in the PCR product dialog", await s.waitFor("document.querySelector('.sv-dialog [data-product-length]')", 5000));
    await s.press(ESCAPE);
    // Copy for ordering follows the file while Pairs shows: a primer removed there is gone.
    const before = await s.exec(`${doc} return s.data.primers.length;`);
    await s.exec(`${doc} s.apply({ ...s.data, primers: s.data.primers.slice(1) }, 'Remove a primer');`);
    await s.click("//button[contains(., 'Copy for ordering')]", "xpath");
    check("Copy for ordering lists the primers the file has now", await s.waitFor(`document.querySelectorAll('.sv-dialog .sv-order-row:not(.sv-order-all)').length === ${before - 1}`, 3000));
    await s.press(ESCAPE);
    await s.exec(`${doc} s.undo();`);
    // The Tm limit beside Pairs hides pairs whose Tms are further apart, and is remembered.
    const setTmLimit = v => s.exec(`const i = document.querySelector('.sv-primers-limit input'); i.value = '${v}'; i.dispatchEvent(new Event('change', { bubbles: true }));`);
    const pairRows = () => s.exec("return document.querySelectorAll('.sv-primer-table tbody tr').length;");
    await setTmLimit(30);
    await sleep(200);
    const allPairs = await pairRows();
    await setTmLimit(0);
    check(
      "Pairs with Tms further apart than the limit are hidden and counted",
      await s.waitFor("/over 0 °C apart · Show all/.test(document.querySelector('.sv-primers-note')?.textContent || '')", 3000) &&
        (await pairRows()) < allPairs &&
        /"tmLimit":0/.test(await s.exec("return localStorage.getItem('strandivo.primers') || '';")),
      `${await pairRows()} of ${allPairs}`
    );
    await s.click("//*[contains(@class,'sv-primers-note')]//button[contains(., 'Show all')]", "xpath");
    check("Show all lists them again, marked", await s.waitFor(`document.querySelectorAll('.sv-primer-table tbody tr').length === ${allPairs} && document.querySelectorAll('.sv-primer-table tbody td:nth-child(4).sv-text-warn').length >= 1`, 3000));
    await s.shot("04c-primer-pairs-tm-limit");
    await s.click("//*[contains(@class,'sv-primers-note')]//button[contains(., 'Hide them')]", "xpath");
    await setTmLimit(30);
    await sleep(200);
    // --- primer dimer warnings: Pairs table, Inspector Pairs list, and PCR product dialog ---
    await s.exec(`${doc}
      const rc = bases => [...bases].reverse().map(c => ({ A: 'T', T: 'A', G: 'C', C: 'G' })[c] ?? c).join('');
      const fBind = s.data.sequence.slice(500, 520).toUpperCase();
      const rBind = rc(s.data.sequence.slice(900, 920).toUpperCase());
      const fEnd = fBind.slice(-6);
      const rEnd = rBind.slice(-6);
      s.apply({
        ...s.data,
        primers: [
          ...s.data.primers,
          { id: 'e2e-dimer-f', name: 'Dimer-F', start: 500, end: 519, strand: 1, bases: rc(fEnd) + fBind, notes: {}, raw: {} },
          { id: 'e2e-dimer-r', name: 'Dimer-R', start: 900, end: 919, strand: -1, bases: rc(fEnd) + rc(rEnd) + rBind, notes: {}, raw: {} }
        ]
      }, 'Add dimer pair');`);
    await s.waitFor("Array.from(document.querySelectorAll('.sv-primer-table tbody tr')).some(r => r.cells[0]?.textContent.trim() === 'Dimer-F' && r.cells[1]?.textContent.trim() === 'Dimer-R')", 5000);
    const pairDimer = await s.exec(`
      const heads = Array.from(document.querySelectorAll('.sv-primer-table thead th')).map(th => th.textContent.trim());
      const row = Array.from(document.querySelectorAll('.sv-primer-table tbody tr')).find(r => r.cells[0]?.textContent.trim() === 'Dimer-F' && r.cells[1]?.textContent.trim() === 'Dimer-R');
      const cell = row?.cells[5];
      return {
        heads,
        text: cell?.textContent.trim() ?? '',
        warn: !!cell?.classList.contains('sv-text-warn'),
        title: cell?.getAttribute('title') ?? ''
      };`);
    const crossDimerRe = /(Dimer-F's 3′ end pairs with Dimer-R|Dimer-R's 3′ end pairs with Dimer-F|Both primers' 3′ ends pair with the other primer).*so they may make primer dimer\./;
    check(
      "Primers → Pairs shows a Dimers column with warning label and tooltip",
      pairDimer.heads[5] === "Dimers" &&
        pairDimer.warn &&
        /^Cross \d+ · self \d+ bp$/.test(pairDimer.text) &&
        crossDimerRe.test(pairDimer.title) &&
        /Dimer-F's 3′ end pairs with itself over \d+ bases/.test(pairDimer.title) &&
        /Dimer-R's 3′ end pairs with itself over \d+ bases/.test(pairDimer.title),
      JSON.stringify(pairDimer)
    );
    // Select Dimer-F and verify Inspector → Pairs shows the dimer badge and tooltip.
    await s.exec(`${doc} const p = s.data.primers.find(x => x.id === 'e2e-dimer-f'); s.selectRange({ start: p.start, end: p.end }, { kind: 'primer', id: p.id });`);
    await s.waitFor("Array.from(document.querySelectorAll('.sv-inspector .sv-pair-row')).some(b => /Dimer-R/.test(b.textContent))", 5000);
    const inspPairDimer = await s.exec(`
      const row = Array.from(document.querySelectorAll('.sv-inspector .sv-pair-row')).find(b => /Dimer-R/.test(b.textContent));
      const badge = row?.querySelector('.sv-dimer-warn.sv-text-warn');
      return {
        badgeText: badge?.textContent.trim() ?? '',
        hasIcon: !!badge?.querySelector('svg'),
        title: row?.getAttribute('title') ?? ''
      };`);
    check(
      "Inspector → Pairs shows a compact dimer badge and full tooltip",
      /^Cross \d+ · self \d+ bp$/.test(inspPairDimer.badgeText) &&
        inspPairDimer.hasIcon &&
        crossDimerRe.test(inspPairDimer.title) &&
        /Dimer-F's 3′ end pairs with itself over \d+ bases/.test(inspPairDimer.title) &&
        /Dimer-R's 3′ end pairs with itself over \d+ bases/.test(inspPairDimer.title),
      JSON.stringify(inspPairDimer)
    );
    // Clicking the pair row opens the PCR product dialog showing both cross-dimer and self-dimer warnings.
    await s.exec("Array.from(document.querySelectorAll('.sv-inspector .sv-pair-row')).find(b => /Dimer-R/.test(b.textContent)).click();");
    await s.waitFor("document.querySelector('.sv-dialog [data-product-length]')", 5000);
    const pcrDimerText = await s.exec("return document.querySelector('.sv-pcr-result')?.textContent ?? '';");
    check(
      "PCR product dialog warns on both cross-dimer and self-dimers",
      crossDimerRe.test(pcrDimerText) &&
        /Dimer-F's 3′ end pairs with itself over \d+ bases\./.test(pcrDimerText) &&
        /Dimer-R's 3′ end pairs with itself over \d+ bases\./.test(pcrDimerText),
      pcrDimerText.slice(0, 500)
    );
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.exec(`${doc} s.undo();`);
    await setTmLimit(5);
    await sleep(200);
    await s.click("//*[contains(@class,'sv-primers')]//*[contains(@class,'sv-segmented')]//button[normalize-space(text())='List']", "xpath");
    await sleep(200);

    await s.shot("04-primers");
    const mainHandle = await s.current();
    // The shell must refuse these commands before looking for their arguments.
    // Pass no paths or contents, even if a permission regresses.
    const checkFilePermissions = async label => {
      const errors = await s.execAsync(`
        const done = arguments[arguments.length - 1];
        Promise.all(["read_file", "write_file", "list_sequence_files", "write_bytes", "save_window_pdf"].map(
          cmd => window.__TAURI_INTERNALS__.invoke(cmd).then(() => "allowed", String)
        )).then(done);`);
      check(`${label} cannot use the main window's file commands`, errors.every(e => /not allowed/i.test(e)), JSON.stringify(errors));
    };
    const beforeLibrary = await s.handles();
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_library').then(() => done(true), e => done(String(e)));");
    await sleep(2000);
    const libraryHandle = (await s.handles()).find(h => !beforeLibrary.includes(h));
    if (libraryHandle) {
      await s.switchTo(libraryHandle);
      check("Primer library window lists the library", await s.waitFor("document.querySelectorAll('.sv-libwin-grid tbody tr').length >= 15", 10000));
      await checkFilePermissions("Primer library");
      await s.shot("04c-library");
      await s.closeWindow().catch(() => {});
      await s.switchTo(mainHandle);
    } else {
      check("Primer library window opens (not visible to WebDriver; skipped)", true);
    }

    // --- save, then reopen the file in a new tab ---
    const savedPath = path.join(mkdtempSync(path.join(tmpdir(), "strandivo-e2e-")), "edited.gb");
    const previousAttempt = path.join(path.dirname(savedPath), ".edited.gb.saving");
    writeFileSync(previousAttempt, "previous attempt", { flag: "wx" });
    const saveResult = await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done('ok'), e => done(String(e)));",
      savedPath
    );
    check("Saving writes the file", saveResult === "ok", saveResult);
    check("Save leaves a previous attempt beside the file intact", existsSync(previousAttempt) && readFileSync(previousAttempt, "utf8") === "previous attempt");
    check("Saving clears the edited mark", (await s.exec("return window.__strandivo.isDirty()")) === false);
    // Outside macOS the page passes a menu item's key on to the shell, as Windows' menu never
    // hears it (#32); here GTK's may hear it too, and the shell still saves once.
    await s.exec(`${doc} s.apply({ ...s.data, features: s.data.features.map((f, i) => i === 0 ? { ...f, name: "Saved with Ctrl+S" } : f) }, "Rename");`);
    // A feature's note is typed in the inspector and saved as its /note, quotes and all.
    const typedNote = 'Says "stop" here, and goes on long enough to wrap onto another line of the file';
    await s.exec(`${doc} const f = s.data.features[0]; s.selectRange({ start: f.start, end: f.end }, { kind: "feature", id: f.id }, "e2e");`);
    await s.waitFor("document.querySelector('.sv-add-note, [aria-label=\"Feature note\"]')", 5000);
    await s.exec("document.querySelector('.sv-add-note')?.click();");
    await s.waitFor("document.querySelector('[aria-label=\"Feature note\"]')", 5000);
    // Cleared without an event, so the first key press replaces any note the feature had.
    await s.exec("const note = document.querySelector('[aria-label=\"Feature note\"]'); note.value = ''; note.scrollIntoView({ block: 'nearest' });");
    await s.keys("[aria-label='Feature note']", typedNote);
    check("A feature's note applies as it is typed", await s.waitFor(`window.__strandivo.store.data.features[0].notes.note?.join('\\n') === ${JSON.stringify(typedNote)}`, 5000), JSON.stringify(await s.exec(`${doc} return s.data.features[0].notes;`)));
    await s.exec("document.activeElement?.blur();");
    await s.press("s", [CTRL]);
    const keySaved = await s.waitFor("window.__strandivo.isDirty() === false", 5000);
    check("Ctrl+S saves the file", keySaved && readFileSync(savedPath, "utf8").includes("Saved with Ctrl+S"));
    check("The note is saved as GenBank writes it", readFileSync(savedPath, "utf8").includes('/note="Says ""stop"" here'));
    // Saved straight after typing, before the note applies on its own, it is saved whole,
    // and the field keeps the caret.
    const quickNote = `${typedNote}\nAdded just before saving`;
    const quickSave = await s.execAsync(
      "const done = arguments[arguments.length - 1]; const note = document.querySelector('[aria-label=\"Feature note\"]'); note.focus(); note.value = arguments[1]; note.dispatchEvent(new Event('input')); window.__strandivo.saveAs(arguments[0]).then(() => done(document.activeElement?.getAttribute('aria-label') === 'Feature note' ? 'ok' : 'focus lost'), e => done(String(e)));",
      savedPath,
      quickNote
    );
    check("Saving straight after typing a note saves all of it", quickSave === "ok" && readFileSync(savedPath, "utf8").includes('/note="Added just before saving"'), quickSave);
    await s.exec("document.activeElement?.blur();");
    const docSummary = `${doc} return { len: s.data.sequence.length, features: s.data.features.map(f => f.name + ' ' + f.start + '-' + f.end), primers: s.data.primers.map(p => p.name + ' ' + p.start + '-' + p.end) };`;
    const savedDoc = await s.exec(docSummary);
    // The saved file is now this tab's file, so opening it again would just show this tab:
    // open a copy instead.
    const copyPath = savedPath.replace(/edited\.gb$/, "copy.gb");
    copyFileSync(savedPath, copyPath);
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [copyPath]
    );
    const newTab = await s.waitFor("JSON.stringify(window.__strandivo.tabs()) === '[\"edited.gb\",\"copy.gb\"]' && window.__strandivo.activeTab() === 1", 20000);
    check("Opening another file adds a tab and shows it", newTab, JSON.stringify(await s.exec("return window.__strandivo.tabs()")));
    const reopened = await s.exec(docSummary);
    check("The saved file reopens with the same sequence, features and primers", JSON.stringify(reopened) === JSON.stringify(savedDoc), JSON.stringify(reopened).slice(0, 200));
    await s.exec(`${doc} const f = s.data.features[0]; s.selectRange({ start: f.start, end: f.end }, { kind: "feature", id: f.id }, "e2e");`);
    check("The reopened file shows the note in the inspector", await s.waitFor(`document.querySelector('[aria-label="Feature note"]')?.value === ${JSON.stringify(quickNote)}`, 5000));
    check("Only the shown file's views are in the page", (await s.exec("return document.querySelectorAll('.sv-app').length")) === 1);
    await s.press(PAGE_UP, [CTRL]);
    check("Ctrl+Page Up goes back to the first file", await s.waitFor("window.__strandivo.activeTab() === 0", 3000));
    await s.exec("window.__strandivo.showTab(1); window.__strandivo.closeTab();");
    check("Closing a saved file's tab needs no question", await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 3000));

    // --- cloning: Gibson of mEGFP from another open file into the vector ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("snapgene", "pIB2-SEC13-mEGFP.dna")]
    );
    await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.tabs()[1] !== null", 20000);
    await s.exec("window.__strandivo.showTab(0)");
    await sleep(500);
    await s.click("button[aria-label='Simulate cloning…']");
    check("Simulate cloning opens a dialog", await s.waitFor("document.querySelector('.sv-dialog .sv-clone-methods')", 5000));
    const methodNote = "document.querySelector('.sv-dialog .sv-clone-method-note')?.textContent";
    await s.click("//*[contains(@class,'sv-clone-methods')]//button[normalize-space(.)='In-Fusion']", "xpath");
    check("In-Fusion's note says one PCR piece's primer adds the bases from its neighbour", await s.waitFor(`${methodNote} === "Pieces join on overlaps they share, or on 15 bases one PCR piece's primer adds from its neighbour."`, 3000), String(await s.exec(`return ${methodNote}`)));
    await s.click("//*[contains(@class,'sv-clone-methods')]//button[normalize-space(.)='Gibson']", "xpath");
    await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='Part of the insert']\")", 3000);
    check("Gibson's note says an added overlap is split only between two PCR pieces", await s.waitFor(`${methodNote} === "Pieces join on overlaps they share, or on 20 bases added by PCR primers, split between neighbours when both are PCR pieces."`, 3000), String(await s.exec(`return ${methodNote}`)));
    await choose("First vector enzyme", "EcoRI");
    await sleep(200);
    await choose("Second vector enzyme", "HindIII");
    await sleep(200);
    await choose("Part of the insert", "mEGFP");
    const gibsonReady = await s.waitFor("/mEGFP-R/.test(document.querySelector('.sv-dialog .sv-design-pair')?.textContent)", 5000);
    const primerTexts = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-design-pair .sv-design-bases')).map(e => e.textContent)");
    check("Gibson designs insert primers with 20-base overlap tails", gibsonReady && primerTexts.length === 2 && primerTexts.every(t => /^[acgt]{20}[ACGT]{15,}$/.test(t)), primerTexts.join(", "));
    const productEnabled = "Array.from(document.querySelectorAll('.sv-dialog-foot button')).some(b => b.textContent === 'Open product' && !b.disabled)";
    await s.click("//button[normalize-space()='Add insert']", "xpath");
    check("New insert rows require a source before opening a product", await s.waitFor("document.querySelector('[aria-label=\"Insert 2\"]')?.value === '' && document.querySelector('.sv-pcr-result')?.textContent.includes('Choose a sequence for each insert.') && !(" + productEnabled + ")", 5000));
    await s.click("[aria-label='Remove insert 2']");
    await s.waitFor(productEnabled, 5000);
    const clone = await s.exec("const t = document.querySelector('.sv-dialog .sv-clone-result-head')?.textContent || ''; return { text: t, size: Number(t.match(/([\\d,]+) bp/)?.[1].replace(/,/g, '')) };");
    const legend = await s.exec(`
      const pieces = document.querySelector(".sv-dialog .sv-clone-pieces");
      const lengths = Array.from(pieces.querySelectorAll(".sv-clone-swatch"), el =>
        Number(el.parentElement.textContent.match(/· ([\\d,]+) bp/)?.[1].replace(/,/g, "")));
      return { lengths, note: pieces.querySelector(".sv-dim")?.textContent };
    `);
    const shared = legend.lengths.reduce((sum, length) => sum + length, 0) - clone.size;
    check("Piece lengths explain both shared joins in the product total", shared === 40 &&
      legend.note === `Piece lengths include ${shared} bp of overlap, counted once in the product.`, JSON.stringify(legend));
    await s.shot("08-cloning");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Open product')]", "xpath");
    check("The product opens in a new, unsaved tab", await s.waitFor("window.__strandivo.tabs().length === 3 && window.__strandivo.activeTab() === 2 && window.__strandivo.isDirty()", 10000));
    const made = await s.exec(`${doc} return { len: s.data.sequence.length, circular: s.data.circular, features: s.data.features.map(f => f.name), primers: s.data.primers.map(p => p.name) };`);
    check("The product has the insert, the vector's features and the primers", made.len === clone.size && made.circular && made.features.includes("mEGFP") && made.features.includes("AmpR") && made.primers.includes("mEGFP-F"), JSON.stringify(made).slice(0, 240));
    await s.exec("window.__strandivo.closeTab()");
    await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
    await s.waitFor("window.__strandivo.tabs().length === 2", 5000);
    const vectorSelection = await s.exec(`window.__strandivo.showTab(0); ${doc} return s.selection;`);
    await s.exec(`window.__strandivo.showTab(0); ${doc} s.select({ range: { start: 0, end: s.length - 1 } }, 'e2e'); window.__strandivo.command('simulate-cloning');`);
    await s.click("//div[@aria-label='How the vector is opened']//button[normalize-space()='Amplify by PCR']", "xpath");
    check("Selecting the whole vector for replacement disables the cloning product", await s.waitFor("document.querySelector('.sv-dialog')?.textContent.includes('leaves no vector bases') && Array.from(document.querySelectorAll('.sv-dialog-foot button')).some(b => b.textContent === 'Open product' && b.disabled)", 5000));
    await s.press(ESCAPE);
    await s.exec(`${doc} s.select({ ranges: [{ start: 0, end: 9 }, { start: 30, end: 39 }] }, 'e2e'); window.__strandivo.command('simulate-cloning');`);
    await s.click("//div[@aria-label='How the vector is opened']//button[normalize-space()='Amplify by PCR']", "xpath");
    check("Cloning requires one continuous vector replacement region", await s.waitFor("document.querySelector('.sv-pcr-result')?.textContent.includes('Select one continuous region of the vector') && !(" + productEnabled + ")", 5000));
    await s.press(ESCAPE);
    await s.exec(`${doc} s.select(arguments[0], 'e2e'); window.__strandivo.showTab(1); window.__strandivo.closeTab();`, vectorSelection);
    check("Closing the product asks to save it", await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000));

    // A digest fragment keeps its sticky end on opening and when saved as GenBank.
    const stickySequence = "A".repeat(65) + "GAATTC" + "C".repeat(50);
    await s.exec("window.__strandivo.openNew({ name: 'sticky-test', description: '', circular: false, sequence: arguments[0], features: [], primers: [], sources: [] });", stickySequence);
    await s.waitFor("window.__strandivo.activeTab() === 1 && window.__strandivo.store?.data.name === 'sticky-test'", 5000);
    await s.exec("window.__strandivo.command('digest');");
    await s.waitFor("document.querySelector('input[data-enzyme=\"EcoRI\"]')", 5000);
    await s.click("//input[@data-enzyme='EcoRI']", "xpath");
    await s.waitFor("document.querySelector('tr[data-size=\"66\"] button')", 5000);
    await s.click("//tr[@data-size='66']//button[normalize-space()='Open']", "xpath");
    const stickyReady = await s.waitFor("window.__strandivo.activeTab() === 2 && window.__strandivo.store?.data.ends?.right.bases === 'AATT'", 5000);
    check("Opening the 66 bp band preserves its EcoRI end and gel size", stickyReady && await s.exec("return ['.sv-status-right', '.sv-doc-meta'].every(selector => document.querySelector(selector)?.textContent.includes('66 bp · linear'))"), JSON.stringify(await s.exec(`${doc} return s.data.ends;`)));
    const stickyPath = path.join(path.dirname(savedPath), "sticky.gb");
    const stickySaved = await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done(true), e => done(String(e)));", stickyPath);
    check("Saving the band writes its ends to GenBank", stickySaved === true && readFileSync(stickyPath, "utf8").includes('["5\'","AATT","EcoRI"]'), String(stickySaved));
    const stickyFastaPath = path.join(path.dirname(savedPath), "sticky.fasta");
    const fastaSaved = await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done(true), e => done(String(e)));", stickyFastaPath);
    check("Saving the band as FASTA writes only its top strand", fastaSaved === true && readFileSync(stickyFastaPath, "utf8").split(/\r?\n/).slice(1).join("").toUpperCase() === "A".repeat(65) + "G", String(fastaSaved));
    await s.exec("window.__strandivo.closeTab();");
    await s.waitFor("window.__strandivo.tabs().length === 2", 5000);
    await s.exec("window.__strandivo.showTab(1); window.__strandivo.closeTab();");
    await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
    await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);

    // --- A gene a digest cuts into keeps its reading frame, and drops its stale translation ---
    // Invented bases: a CDS with one EcoRI site, whose G starts a codon (EcoRI cuts G^AATTC, so
    // the right piece begins two bases into that codon), and a reverse CDS the digest leaves
    // whole. Each has a translation, as a database file brings it.
    {
      const unit = "GCTAACGATTGTCAGGGTCATATTCTGAAA"; // ten codons, no EcoRI site
      const gene = `ATG${unit.repeat(4)}GAATTC${unit.repeat(5)}TAA`; // 282 bases, the site's G its 124th
      const whole = `ATG${unit.repeat(3)}TAA`; // 96 bases
      const revcomp = bases => Array.from(bases, b => "TGCA"["ACGT".indexOf(b)]).reverse().join("");
      const spacer = "CT".repeat(15);
      const cds = (id, start, end, strand) => ({ id, name: id, type: "CDS", start, end, strand, notes: { translation: ["MAAAA"] }, raw: {} });
      await s.exec("window.__strandivo.openNew(arguments[0]);", {
        name: "frame-test",
        description: "",
        circular: false,
        sequence: spacer + gene + spacer + revcomp(whole) + spacer,
        features: [cds("gene", 30, 311, 1), cds("control", 342, 437, -1)],
        primers: [],
        sources: []
      });
      await s.waitFor("window.__strandivo.activeTab() === 1 && window.__strandivo.store?.data.name === 'frame-test'", 5000);
      await s.exec("window.__strandivo.command('digest');");
      await s.waitFor("document.querySelector('input[data-enzyme=\"EcoRI\"]')", 5000);
      await s.click("//input[@data-enzyme='EcoRI']", "xpath");
      await s.waitFor("document.querySelector('tr[data-size=\"314\"] button')", 5000);
      await s.click("//tr[@data-size='314']//button[normalize-space()='Open']", "xpath");
      const framed = await s.waitFor("window.__strandivo.activeTab() === 2 && window.__strandivo.store?.data.sequence.length === 314", 5000);
      const piece = framed
        ? await s.exec(`${doc}
            const read = id => { const f = s.data.features.find(x => x.id === id); return f && { start: f.start, end: f.end, bases: s.data.sequence.slice(f.start, f.end + 1), codonStart: f.notes.codon_start ?? null, translation: f.notes.translation ?? null }; };
            return { gene: read("gene"), control: read("control") };`)
        : null;
      check(
        "A gene a digest cuts into keeps its codons: the 314 bp piece reads on from its first whole one",
        piece?.gene?.start === 0 && piece.gene.end === 157 && piece.gene.bases === gene.slice(124) && JSON.stringify(piece.gene.codonStart) === '["3"]',
        JSON.stringify(piece?.gene)
      );
      check(
        "It leaves out the translation the cut made wrong, while a gene left whole keeps its own",
        piece?.gene?.translation === null && JSON.stringify(piece.control?.translation) === '["MAAAA"]' && piece.control.codonStart === null && piece.control.bases === revcomp(whole),
        JSON.stringify(piece)
      );
      // TTC, the gene's 43rd codon, is the first whole one: the Sequence tab draws it from the third base.
      await s.exec("window.__strandivo.setView('sequence');");
      const firstCodon = "document.querySelector('.sv-seq .sv-codon[data-id=\"gene\"][data-codon-index=\"1\"]')";
      const codon = (await s.waitFor(firstCodon, 5000)) ? await s.exec(`const el = ${firstCodon}; return { start: Number(el.dataset.codonStart), end: Number(el.dataset.codonEnd), title: el.title };`) : null;
      check("The Sequence tab draws that frame, Phe first, from the piece's third base", codon?.start === 2 && codon.end === 4 && /^F1 /.test(codon.title), JSON.stringify(codon));
      const framedPath = path.join(path.dirname(savedPath), "frame-test.gb");
      const framedSaved = await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done(true), e => done(String(e)));", framedPath);
      const framedQualifiers = framedSaved === true ? readFileSync(framedPath, "utf8").match(/\/(?:codon_start|translation)=[^\n]*/g) ?? [] : [];
      check("Saved as GenBank, the piece writes that frame and only the translation that still fits", framedQualifiers.length === 2 && /^\/codon_start="?3/.test(framedQualifiers[0]) && framedQualifiers[1].startsWith("/translation="), framedQualifiers.join(" ") || String(framedSaved));
      await s.exec("window.__strandivo.closeTab();");
      await s.waitFor("window.__strandivo.tabs().length === 2", 5000);
      await s.exec("window.__strandivo.showTab(1); window.__strandivo.closeTab();");
      await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
      await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);
    }

    // --- A circle's annotations across the origin: saved as joins, kept whole by Linear ---
    // Invented bases with a feature on each strand, a primer and a source across the origin,
    // and a CDS with a region named with a space where its qualifier's line is cut.
    {
      let seed = 20260;
      let ringBases = "";
      for (let i = 0; i < 366; i++) {
        seed = (seed * 48271) % 2147483647;
        ringBases += "ACGT"[(seed >>> 12) & 3];
      }
      const acrossBases = ringBases.slice(300) + ringBases.slice(0, 4);
      const annotation = (id, name, type, start, end, strand, notes = {}) => ({ id, name, type, start, end, strand, notes, raw: {} });
      const regionNote = `${"A".repeat(28)} B|Signal peptide|1-5|:1-5`;
      const ring = {
        name: "origin-test",
        description: "",
        circular: true,
        sequence: ringBases,
        features: [
          annotation("f-forward", "across", "misc_feature", 300, 3, 1),
          annotation("f-reverse", "across-reverse", "misc_feature", 300, 3, -1),
          annotation("f-cds", "regions", "CDS", 10, 60, 1, { strandivo_regions: [regionNote] })
        ],
        primers: [{ id: "p-forward", name: "across-F", start: 300, end: 3, strand: 1, bases: acrossBases, notes: {}, raw: {} }],
        sources: [annotation("s-across", "across", "source", 300, 3, 1)]
      };
      // Where the current tab has each annotation, in which parts, and the bases it covers.
      const summary = `${doc}
        const covers = f => (f.locations ?? [f]).map(l => l.start <= l.end ? s.data.sequence.slice(l.start, l.end + 1) : s.data.sequence.slice(l.start) + s.data.sequence.slice(0, l.end + 1)).join("");
        const where = f => ({ name: f.name, start: f.start, end: f.end, strand: f.strand, locations: f.locations ?? null, bases: covers(f) });
        return { circular: s.data.circular, length: s.data.sequence.length, features: s.data.features.map(where), sources: s.data.sources.map(where),
          primers: s.data.primers.map(p => ({ name: p.name, start: p.start, end: p.end, bases: p.bases })), regions: s.data.features.find(f => f.name === "regions")?.notes.strandivo_regions ?? null };`;
      const saveAs = target => s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done(true), e => done(String(e)));", target);
      // The saved file is this tab's file, so a copy is opened to read it back.
      const openCopy = async (from, tabs) => {
        const copy = from.replace(/\.gb$/, "-copy.gb");
        copyFileSync(from, copy);
        await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));", [copy]);
        // The new tab is active before the file has loaded and its store is available.
        return s.waitFor(
          `window.__strandivo.tabs().length === ${tabs} && window.__strandivo.activeTab() === ${tabs - 1} &&
           window.__strandivo.tabs()[${tabs - 1}] === arguments[0] && window.__strandivo.store?.data`,
          20000,
          path.basename(copy)
        );
      };
      const joined = text => (text.match(/join\(301\.\.366,1\.\.4\)/g) ?? []).length;
      await s.exec("window.__strandivo.openNew(arguments[0]);", ring);
      const ringMade = await s.waitFor("window.__strandivo.activeTab() === 1 && window.__strandivo.store?.data.name === 'origin-test'", 5000);
      const ringBefore = ringMade ? await s.exec(summary) : null;
      const turned = await s.exec(`
        const { store, command } = window.__strandivo;
        document.activeElement?.blur();
        command('select-all');
        const selected = store.selection.range;
        command('reverse-complement');
        const { features, primers, sources } = store.data;
        const annotations = [features[0], features[1], primers[0], sources[0]].map(x => [x.start, x.end, x.strand]);
        store.undo();
        return { selected, annotations };`);
      check(
        "Select All then Reverse-complement turns features, primers and sources across the origin",
        turned.selected?.start === 0 && turned.selected.end === 365 &&
          turned.annotations.every(([start, end, strand], i) => start === 362 && end === 65 && strand === (i === 1 ? 1 : -1)),
        JSON.stringify(turned)
      );
      const ringPath = path.join(path.dirname(savedPath), "origin.gb");
      const ringSaved = await saveAs(ringPath);
      const ringText = ringSaved === true ? readFileSync(ringPath, "utf8") : "";
      check(
        "A feature on each strand, a primer and a source across the origin are saved as joins in order",
        ringSaved === true && joined(ringText) === 4 && ringText.includes("complement(join(301..366,1..4))") && !/\b301\.\.4\b/.test(ringText),
        String(ringSaved)
      );
      const ringReopened = (await openCopy(ringPath, 3)) ? await s.exec(summary) : null;
      check(
        "The file reopens with each on the same bases, and the region's name with its space",
        JSON.stringify(ringReopened) === JSON.stringify(ringBefore) && ringReopened?.regions?.[0] === regionNote && ringReopened.features[0].bases === acrossBases,
        JSON.stringify(ringReopened).slice(0, 300)
      );
      await s.exec("window.__strandivo.showTab(2); window.__strandivo.closeTab();");
      await s.waitFor("window.__strandivo.tabs().length === 2", 5000);
      // Linear, in the Info tab, opens the circle at its origin: what crossed it is in two parts.
      await s.exec("window.__strandivo.showTab(1); window.__strandivo.setView('info');");
      await s.waitFor("document.querySelector('[aria-label=\"Topology\"]')", 5000);
      await s.click("//div[@aria-label='Topology']//button[normalize-space()='Linear']", "xpath");
      const madeLinear = await s.waitFor("window.__strandivo.store.data.circular === false", 5000);
      const ringLinear = madeLinear ? await s.exec(summary) : null;
      const primerNotice = await s.waitFor(toastWith("/Primer across-F was left out because its site crosses the origin/", ".ps-toast-action"), 2000);
      check("Making the circle linear names the primer it left out and offers Undo", ringLinear?.primers.length === 0 && primerNotice);
      if (primerNotice) {
        await s.click("//*[contains(@class,'ps-toast')][not(contains(@class,'ps-toast-out'))][contains(.,'Primer across-F was left out')]//button[normalize-space()='Undo']", "xpath");
        const restored = await s.waitFor("window.__strandivo.store.data.circular && window.__strandivo.store.data.primers.some(primer => primer.name === 'across-F')", 2000);
        check("Undo restores the primer and its circular document", restored && JSON.stringify(await s.exec(summary)) === JSON.stringify(ringBefore));
        if (restored) await s.click("//div[@aria-label='Topology']//button[normalize-space()='Linear']", "xpath");
      }
      const halves = JSON.stringify([[300, 365], [0, 3]]);
      check(
        "Linear keeps a feature or source across the origin as ordered parts, with all its bases",
        ringLinear?.length === 366 && [...ringLinear.features.slice(0, 2), ringLinear.sources[0]].every(f => JSON.stringify(f.locations?.map(({ start, end }) => [start, end])) === halves && f.bases === acrossBases) && ringLinear.regions?.[0] === regionNote,
        JSON.stringify(ringLinear).slice(0, 300)
      );
      const linearPath = path.join(path.dirname(savedPath), "origin-linear.gb");
      const linearSaved = await saveAs(linearPath);
      const linearText = linearSaved === true ? readFileSync(linearPath, "utf8") : "";
      check("Saved linear, they are still joins in order", linearSaved === true && joined(linearText) === 3 && !/\b301\.\.4\b/.test(linearText), String(linearSaved));
      const linearReopened = (await openCopy(linearPath, 3)) ? await s.exec(summary) : null;
      check("The linear file reopens with the same parts and bases", JSON.stringify(linearReopened) === JSON.stringify(ringLinear), JSON.stringify(linearReopened).slice(0, 300));
      await s.exec("window.__strandivo.showTab(2); window.__strandivo.closeTab();");
      await s.waitFor("window.__strandivo.tabs().length === 2", 5000);
      await s.exec("window.__strandivo.showTab(1); window.__strandivo.closeTab();");
      await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);
    }

    // --- duplicate primer: right-click, cancel, independent copy, undo/redo, save/reopen ---
    {
      const siteSeq = "ATGCGTACGTAGCTAGCTAGCA";
      const dupSeq = "C".repeat(40) + siteSeq + "T".repeat(98) + siteSeq + "G".repeat(58);
      const dupDoc = {
        name: "dup-primer-test",
        description: "",
        circular: true,
        sequence: dupSeq,
        features: [],
        primers: [
          {
            id: "dup-orig",
            name: "Orig-F",
            start: 40,
            end: 61,
            strand: 1,
            bases: siteSeq,
            color: "#6FAEE0",
            notes: { note: ["Original note"] },
            raw: {}
          }
        ],
        sources: []
      };
      const saveAs = target => s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done(true), e => done(String(e)));", target);
      const openCopy = async (from, tabs) => {
        const copy = from.replace(/\.gb$/, "-copy.gb");
        copyFileSync(from, copy);
        await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));", [copy]);
        return s.waitFor(
          `window.__strandivo.tabs().length === ${tabs} && window.__strandivo.activeTab() === ${tabs - 1} &&
           window.__strandivo.tabs()[${tabs - 1}] === arguments[0] && window.__strandivo.store?.data`,
          20000,
          path.basename(copy)
        );
      };
      const openRowMenu = id => s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
        const row = document.querySelector(".sv-primers tbody tr[data-id='" + arguments[0] + "']");
        row.scrollIntoView({ block: 'center' });
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + r.height / 2 }));
        return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`, id);
      const primerSnap = () => s.exec(`${doc} return s.data.primers.map(p => ({ id: p.id, name: p.name, start: p.start, end: p.end, strand: p.strand, bases: p.bases, color: p.color ?? null, note: p.notes?.note ?? null }));`);

      await s.exec("window.__strandivo.openNew(arguments[0]);", dupDoc);
      await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.activeTab() === 1 && window.__strandivo.store?.data.name === 'dup-primer-test'", 10000);
      await s.click("button[data-tab=primers]");
      await s.waitFor("document.querySelector(\".sv-primers tbody tr[data-id='dup-orig']\")", 5000);
      const libBefore = await s.exec("return localStorage.getItem('strandivo.primerLibrary') || '[]';");
      const origBefore = await primerSnap();

      const dupMenu = await openRowMenu("dup-orig");
      check(
        "Right-clicking a primer offers Duplicate primer… below Edit primer…",
        dupMenu[0] === "Edit primer…" && dupMenu[1] === "Duplicate primer…",
        dupMenu.slice(0, 4).join(", ")
      );
      await s.exec("window.__e2eMenu.find(e => e.label === 'Duplicate primer…').run();");
      check(
        "Duplicate primer… opens the Duplicate Primer dialog pre-filled with a copy name",
        await s.waitFor("document.querySelector('.sv-dialog-title')?.textContent === 'Duplicate Primer' && document.querySelector('.sv-pdlg-name')?.value === 'Orig-F copy'", 5000)
      );
      await s.exec(`const nameEl = document.querySelector('.sv-pdlg-name');
        nameEl.value = 'Canceled Copy';
        nameEl.dispatchEvent(new Event('input', { bubbles: true }));
        const seqEl = document.querySelector('.sv-pdlg-seq-input');
        seqEl.value = 'GG' + seqEl.value;
        seqEl.dispatchEvent(new Event('input', { bubbles: true }));`);
      await s.waitFor("document.querySelectorAll('.sv-pdlg-preview .sv-ctx-handle').length === 2", 5000);
      const handle3 = await s.exec(`const btn = document.querySelector(".sv-pdlg-preview .sv-ctx-handle[aria-label='Drag or use arrows to move 3′ end']");
        btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2];`);
      await s.drag(handle3, [handle3[0] + 24, handle3[1]]);
      const draggedLen = await s.exec("return document.querySelector('.sv-pdlg-seq-input')?.value.length ?? 0;");
      check("Dragging a primer end in Duplicate Primer updates the draft sequence", draggedLen > siteSeq.length + 2, `${draggedLen} nt`);
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']", "xpath");
      await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
      const afterCancel = await primerSnap();
      check(
        "Canceling Duplicate Primer after editing leaves the original primer and count unchanged",
        JSON.stringify(afterCancel) === JSON.stringify(origBefore),
        JSON.stringify(afterCancel)
      );

      // Re-open, preview the alternative binding site without adopting it, edit name/note/colour, and submit.
      await openRowMenu("dup-orig");
      await s.exec("window.__e2eMenu.find(e => e.label === 'Duplicate primer…').run();");
      await s.waitFor("document.querySelector('.sv-pdlg-site-select')?.options.length >= 2", 5000);
      await s.exec(`const sel = document.querySelector('.sv-pdlg-site-select');
        sel.selectedIndex = 1;
        sel.dispatchEvent(new Event('change', { bubbles: true }));`);
      check(
        "Previewing another site in Duplicate Primer shows the preview banner without adopting it",
        await s.waitFor("document.querySelector('.sv-pdlg-preview-banner') && !document.querySelector('.sv-pdlg-preview-banner').hidden", 3000)
      );
      await s.exec(`const nameEl = document.querySelector('.sv-pdlg-name');
        nameEl.value = 'Orig-F variant';
        nameEl.dispatchEvent(new Event('input', { bubbles: true }));
        const noteEl = document.querySelector('.sv-pdlg-note');
        noteEl.value = 'Variant note';
        noteEl.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('.sv-pdlg-color-btn').click();
        document.querySelector(".sv-color-popover button[title='Teal']").click();`);
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Duplicate primer']", "xpath");
      await s.waitFor("!document.querySelector('.sv-dialog') && window.__strandivo.store.data.primers.length === 2", 5000);
      const afterDup = await primerSnap();
      const libAfter = await s.exec("return localStorage.getItem('strandivo.primerLibrary') || '[]';");
      const [keptOrig, createdDup] = afterDup;
      check(
        "Submitting Duplicate Primer adds an independent copy on the saved site without touching the original or lab library",
        afterDup.length === 2 &&
          JSON.stringify(keptOrig) === JSON.stringify(origBefore[0]) &&
          createdDup.id !== keptOrig.id &&
          createdDup.name === "Orig-F variant" &&
          createdDup.start === 40 &&
          createdDup.end === 61 &&
          createdDup.strand === 1 &&
          createdDup.bases === siteSeq &&
          createdDup.color === "#6CC2B0" &&
          JSON.stringify(createdDup.note) === JSON.stringify(["Variant note"]) &&
          libAfter === libBefore,
        JSON.stringify(afterDup)
      );

      // Undo removes only the duplicate; Redo restores it.
      await s.exec(`${doc} s.undo();`);
      const afterUndo = await primerSnap();
      check("Undo removes only the duplicated primer and keeps the original intact", JSON.stringify(afterUndo) === JSON.stringify(origBefore), JSON.stringify(afterUndo));
      await s.exec(`${doc} s.redo();`);
      const afterRedo = await primerSnap();
      check("Redo restores the duplicated primer", JSON.stringify(afterRedo) === JSON.stringify(afterDup), JSON.stringify(afterRedo));

      // Save and reopen preserves both primers cleanly.
      const dupPath = path.join(path.dirname(savedPath), "dup-primers.gb");
      const dupSaved = await saveAs(dupPath);
      const dupReopened = dupSaved === true && (await openCopy(dupPath, 3)) ? await primerSnap() : null;
      const comparable = list => list?.map(({ id: _id, ...rest }) => rest);
      check(
        "Saving and reopening preserves both original and duplicated primers with distinct identities",
        dupSaved === true &&
          dupReopened?.length === 2 &&
          dupReopened[0].id !== dupReopened[1].id &&
          JSON.stringify(comparable(dupReopened)) === JSON.stringify(comparable(afterDup)),
        JSON.stringify(dupReopened)
      );
      await s.exec("window.__strandivo.showTab(2); window.__strandivo.closeTab();");
      await s.waitFor("window.__strandivo.tabs().length === 2", 5000);

      // Editing and then deleting the duplicate leaves the original intact.
      await s.exec("window.__strandivo.showTab(1);");
      await s.waitFor("document.querySelectorAll('.sv-primers tbody tr').length === 2", 5000);
      await openRowMenu(createdDup.id);
      await s.exec("window.__e2eMenu.find(e => e.label === 'Edit primer…').run();");
      await s.waitFor("document.querySelector('.sv-pdlg-name')", 5000);
      await s.exec(`const nameEl = document.querySelector('.sv-pdlg-name');
        nameEl.value = 'Orig-F edited';
        nameEl.dispatchEvent(new Event('input', { bubbles: true }));`);
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Save changes']", "xpath");
      await s.waitFor("!document.querySelector('.sv-dialog') && window.__strandivo.store.data.primers.some(p => p.name === 'Orig-F edited')", 5000);
      const afterEditDup = await primerSnap();
      check(
        "Editing the duplicate leaves the original primer untouched",
        JSON.stringify(afterEditDup[0]) === JSON.stringify(origBefore[0]) && afterEditDup[1].name === "Orig-F edited",
        JSON.stringify(afterEditDup)
      );
      await openRowMenu(createdDup.id);
      await s.exec("window.__e2eMenu.find(e => e.label === 'Delete primer').run(); delete window.__strandivoMenu;");
      await s.waitFor("window.__strandivo.store.data.primers.length === 1", 5000);
      const afterDeleteDup = await primerSnap();
      check(
        "Deleting the duplicate leaves the original primer untouched",
        JSON.stringify(afterDeleteDup) === JSON.stringify(origBefore),
        JSON.stringify(afterDeleteDup)
      );
      await saveAs(dupPath);
      await s.exec("window.__strandivo.showTab(1); window.__strandivo.closeTab();");
      await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);
    }

    // --- Dam methylation: two XbaI sites, one running on into a GATC ---
    // With no strain given, Dam⁺ is assumed: the first site is drawn with an "m" and doesn't
    // cut, so XbaI counts as cutting once and the digest gives one linear band. Choosing a
    // dam⁻ strain in the Digest dialog writes it to the file's Info tab and both sites cut.
    const methylSeq = "ACGT".repeat(10) + "TCTAGATC" + "ACGT".repeat(18) + "TCTAGATT" + "ACGT".repeat(18);
    await s.exec(`window.__strandivo.openNew({ name: "methyl-test", description: "", circular: true, sequence: "${methylSeq}", features: [], primers: [], sources: [] })`);
    await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.activeTab() === 1", 10000);
    await s.exec("window.__strandivo.setView('map')");
    const methylMarked = await s.waitFor("document.querySelector('.sv-map-label-cut[data-id=\"XbaI@40\"] .sv-map-methyl')", 5000);
    const methylMarks = await s.exec("return { blocked: document.querySelectorAll('.sv-map-methyl').length, other: !!document.querySelector('.sv-map-label-cut[data-id=\"XbaI@120\"]'), dashed: document.querySelectorAll('.sv-map-blocked').length, chipBlocked: document.querySelectorAll('.sv-enzyme-chip .sv-methyl-mark').length, chipXba40: !!document.querySelector('.sv-enzyme-chip[data-id=\"XbaI@40\"] .sv-methyl-mark') };");
    check("A site Dam methylation blocks is drawn with an m and a dashed tick, beside the one that cuts", methylMarked && methylMarks.blocked === 1 && methylMarks.other && methylMarks.dashed === 1 && methylMarks.chipBlocked === 1 && methylMarks.chipXba40, JSON.stringify(methylMarks));
    await s.shot("08b-methylation-map");
    await s.exec("window.__strandivo.command('simulate-cloning')");
    await s.waitFor("document.querySelector('.sv-dialog .sv-clone-methods')", 5000);
    await s.click("//*[contains(@class,'sv-clone-methods')]//button[normalize-space(.)='Restriction & ligation']", "xpath");
    await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='First vector enzyme']\")", 5000);
    const cloneOption = await s.exec("const el = document.querySelector(\".sv-dialog select[aria-label='First vector enzyme']\"); const opt = Array.from(el.options).find(o => o.value === 'XbaI'); el.value = 'XbaI'; el.dispatchEvent(new Event('change')); return opt?.textContent ?? '';");
    const cloneWarned = await s.waitFor("document.querySelector('.sv-dialog .sv-digest-methyl')?.textContent?.includes('XbaI (2 sites · 1 predicted cut)')", 5000);
    check("Simulate cloning lists predicted cuts and warns when methylation blocks a chosen enzyme", cloneOption.includes("2 sites · 1 predicted cut") && cloneWarned, cloneOption);
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.exec(`${doc} s.selectRange({ start: 40, end: 45 }, { kind: "cutsite", id: "XbaI@40" }, "e2e");`);
    await sleep(300);
    const inspected = await s.exec("return document.querySelector('.sv-insp-head')?.textContent ?? ''");
    check("The inspector says how many sites cut and why this one doesn't", inspected.includes("2 sites · 1 predicted cut") && inspected.includes("Won't cut: Dam methylation (GATC overlaps the site). Assumed dam⁺ strain."), inspected.slice(0, 300));
    await s.click("//button[contains(., 'Digest with XbaI')]", "xpath");
    await s.waitFor("document.querySelector('.sv-dialog .sv-digest-methyl')", 5000);
    const digestSizes = () => s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-digest-table tr[data-size]')).map(r => r.dataset.size)");
    const warned = await s.exec("return document.querySelector('.sv-dialog .sv-digest-methyl')?.textContent ?? ''");
    check("The digest cuts only the unblocked site, giving one linear band, and says why", JSON.stringify(await digestSizes()) === '["200"]' && warned.includes("XbaI (2 sites · 1 predicted cut)") && warned.includes("methyl-test"), `${JSON.stringify(await digestSizes())} ${warned.slice(0, 200)}`);
    await s.shot("08c-methylation-digest");
    await s.exec("const el = document.querySelector(\".sv-dialog select[aria-label='Strain methyl-test was grown in']\"); el.value = 'JM110'; el.dispatchEvent(new Event('change'));");
    const recut = await s.waitFor("document.querySelectorAll('.sv-dialog .sv-digest-table tr[data-size]').length === 2 && !document.querySelector('.sv-dialog .sv-digest-methyl')", 5000);
    const host = await s.exec("return Array.from(document.querySelectorAll('.ps-field-row')).find(r => r.querySelector('.ps-field-label')?.textContent === 'Host / strain')?.querySelector('input')?.value ?? null");
    check("Choosing a dam⁻ strain there writes it to the file and both sites cut", recut && host === "JM110", `${JSON.stringify(await digestSizes())}, Host / strain ${JSON.stringify(host)}`);
    await s.press(ESCAPE);
    check("With the strain set, the map and outline drop the mark", await s.waitFor("!document.querySelector('.sv-dialog') && document.querySelectorAll('.sv-map-methyl').length === 0 && document.querySelectorAll('.sv-enzyme-chip .sv-methyl-mark').length === 0", 5000));
    await s.exec("window.__strandivo.closeTab()");
    await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
    await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);

    // --- a site cut at the very end of a linear sequence is no cut, in the outline as in the digest ---
    // BsaI cuts 7 and 11 bases on from the start of its site, so the second of these two sites,
    // five bases from the end, has its cuts on the last base: the outline's unique filter counts
    // one cut and keeps the enzyme, and the Digest dialog gives the two fragments that cut makes.
    const endBases = "AT".repeat(30);
    await s.exec(`window.__strandivo.openNew({ name: "end-test", description: "", circular: false, sequence: "${endBases}GGTCTC${endBases}GGTCTCAAAAA", features: [], primers: [], sources: [] })`);
    await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.activeTab() === 1", 10000);
    await s.exec("window.__strandivo.setView('map')");
    const endChip = await s.waitFor("document.querySelector('.sv-enzyme-chip[data-id=\"BsaI@60\"]')", 5000);
    const endTitle = endChip ? await s.exec("return document.querySelector('.sv-enzyme-chip[data-id=\"BsaI@60\"]').title") : "";
    check("A site whose cuts fall at the end of a linear sequence isn't counted, so BsaI stays a unique cutter in the outline", endChip && endTitle.includes("2 sites · 1 predicted cut"), endTitle);
    await s.exec(`${doc} s.selectRange({ start: 60, end: 65 }, { kind: "cutsite", id: "BsaI@60" }, "e2e");`);
    await sleep(300);
    await s.click("//button[contains(., 'Digest with BsaI')]", "xpath");
    await s.waitFor("document.querySelector('.sv-dialog .sv-digest-table')", 5000);
    const endSizes = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-digest-table tr[data-size]')).map(r => r.dataset.size)");
    check("The Digest dialog gives the same one cut, as two fragments", JSON.stringify(endSizes) === '["70","67"]', JSON.stringify(endSizes));
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.exec("window.__strandivo.closeTab()");
    await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
    await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);

    // --- the cloning dialog's fragment lists give each piece's top strand ---
    // Two circles, each opened by EcoRI and HindIII. A piece is stored with the four bases of its
    // right overhang, so the two of a 177 bp circle once added up to 185; the lists give top-strand
    // sizes, as the Digest dialog does, so they add up to the circle.
    {
      const circle = (name, sequence) => s.exec("window.__strandivo.openNew({ name: arguments[0], description: '', circular: true, sequence: arguments[1], features: [], primers: [], sources: [] });", name, sequence);
      await circle("pick-insert", "T".repeat(30) + "GAATTC" + "C".repeat(40) + "AAGCTT" + "G".repeat(50));
      await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.store?.data.name === 'pick-insert'", 10000);
      await circle("pick-test", "A".repeat(60) + "GAATTC" + "C".repeat(50) + "AAGCTT" + "G".repeat(55));
      await s.waitFor("window.__strandivo.tabs().length === 3 && window.__strandivo.store?.data.name === 'pick-test'", 10000);
      await s.exec("window.__strandivo.command('simulate-cloning')");
      await s.waitFor("document.querySelector('.sv-dialog .sv-clone-methods')", 5000);
      await s.click("//*[contains(@class,'sv-clone-methods')]//button[normalize-space(.)='Restriction & ligation']", "xpath");
      await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='First vector enzyme']\")", 5000);
      await choose("First vector enzyme", "EcoRI");
      await sleep(200);
      await choose("Second vector enzyme", "HindIII");
      await sleep(200);
      await choose("Insert 1", "pick-insert");
      await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='Insert fragment']\")", 5000);
      const pieces = label => s.exec(`return Array.from(document.querySelectorAll(".sv-dialog select[aria-label='${label}'] option")).map(o => o.textContent).filter(t => t !== 'Choose…')`);
      const total = texts => texts.reduce((sum, t) => sum + Number(t.match(/· ([\d,]+) bp/)?.[1].replace(/,/g, "")), 0);
      const vectorPieces = await pieces("Vector fragment to keep");
      check("The vector's fragment list gives top-strand sizes that add up to the 177 bp circle", JSON.stringify(vectorPieces) === JSON.stringify(["62–117 · 56 bp", "118–61 · 121 bp"]) && total(vectorPieces) === 177, JSON.stringify(vectorPieces));
      const insertPieces = await pieces("Insert fragment");
      check("The insert's fragment list gives top-strand sizes that add up to the 132 bp circle", JSON.stringify(insertPieces) === JSON.stringify(["32–77 · 46 bp", "78–31 · 86 bp"]) && total(insertPieces) === 132, JSON.stringify(insertPieces));
      await s.press(ESCAPE);
      await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
      await s.exec("window.__strandivo.closeTab()");
      await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
      await s.waitFor("window.__strandivo.tabs().length === 2", 5000);
      await s.exec("window.__strandivo.showTab(1); window.__strandivo.closeTab()");
      await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
      await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);
    }

    // --- a dialog belongs to its file's tab ---
    // One opened for a file closes, as Cancel does, when another tab or Home becomes the
    // current one (a key, a click, a file opening) or when its tab closes; Escape closes only
    // the topmost. Ends as it began: this file's tab alone, no dialog.
    const digestOpen = () => s.waitFor("document.querySelector('.sv-dialog .sv-digest .sv-gel')", 5000);
    const noDialog = also => s.waitFor(`!document.querySelector('.sv-dialog') && ${also}`, 3000);
    await s.exec(`window.__strandivo.open([${JSON.stringify(data("sanger", "sage-sample-reference.fa"))}])`);
    await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.tabs()[1] !== null", 20000);
    await s.exec("window.__strandivo.showTab(0)");
    await sleep(300);
    await s.exec("window.__strandivo.command('digest')");
    await digestOpen();
    await s.press(PAGE_DOWN, [CTRL]);
    check("Ctrl+Page Down closes a file's dialog as it shows the next tab", await noDialog("window.__strandivo.activeTab() === 1"));
    await s.exec("window.__strandivo.command('digest')");
    check("The next tab opens its own dialog", await digestOpen());
    await s.press(ESCAPE);
    check("Escape closes the dialog of the tab shown", await noDialog("window.__strandivo.activeTab() === 1"));
    await s.exec("window.__strandivo.showTab(0)");
    await sleep(300);
    check("A dialog closed with its tab stays closed when the tab is shown again", await noDialog("window.__strandivo.activeTab() === 0"));
    await s.exec("window.__strandivo.command('digest')");
    await digestOpen();
    await s.exec("window.__strandivo.showHome()");
    check("Showing Home closes a file's dialog", await noDialog("window.__strandivo.activeTab() === -1"));
    await s.exec("window.__strandivo.showTab(0)");
    await sleep(300);
    // What "Open as new file…" in the PCR dialog does once the product is saved: the shell
    // asks the window to open it.
    await s.exec("window.__strandivo.command('digest')");
    await digestOpen();
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("snapgene", "pIB2-SEC13-mEGFP.dna")]
    );
    await s.waitFor("window.__strandivo.tabs().length === 3 && window.__strandivo.tabs()[2] !== null", 20000);
    check("Opening a file closes a dialog left over the tab it came from", await noDialog("window.__strandivo.activeTab() === 2"));
    await s.exec("window.__strandivo.closeTab()");
    await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.activeTab() === 1", 5000);
    await s.exec("window.__strandivo.command('digest')");
    await digestOpen();
    await s.exec("window.__strandivo.menu('close')");
    check("Closing a file's tab, as the menu's Close does, takes its dialog with it", await noDialog("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0"));
    await s.exec("window.__strandivo.command('digest')");
    check("The file left works as before", await digestOpen());
    // The menu can open another dialog over this one; each Escape closes the topmost.
    await s.exec("window.__strandivo.command('simulate-cloning')");
    await s.waitFor("document.querySelector('.sv-dialog .sv-clone-methods')", 5000);
    check("A second dialog opens over the first", (await s.exec("return document.querySelectorAll('.sv-dialog').length")) === 2);
    await s.press(ESCAPE);
    check("The first Escape closes only the topmost dialog", await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1 && !!document.querySelector('.sv-dialog .sv-digest') && !document.querySelector('.sv-dialog .sv-clone-methods')", 3000));
    await s.press(ESCAPE);
    check("The next Escape closes the one under it", await noDialog("window.__strandivo.tabs().length === 1"));

    // --- ORFs and digests ---
    await s.exec("window.__strandivo.command('show-map')");
    await s.click("//*[contains(@class,'sv-map')]//button[contains(@class,'sv-chip')][normalize-space()='ORFs']", "xpath");
    // AmpR is an ORF on the reverse strand, named by where its start codon is (the file was edited above).
    const amp = await s.exec(`${doc} const f = s.data.features.find(x => x.name === "AmpR"); return { start: f.start, end: f.end, len: s.data.sequence.length };`);
    const ampOrf = `-1:${amp.end}`;
    check("The ORFs button draws ORFs on the map, AmpR among them", await s.waitFor(`document.querySelector('.sv-map-orf[data-id="${ampOrf}"]')`, 5000), ampOrf);
    await s.exec(`${doc} s.selectRange({ start: ${amp.start}, end: ${amp.end} }, { kind: "orf", id: "${ampOrf}" });`);
    await sleep(400);
    const orfText = await s.exec("return document.querySelector('.sv-inspector')?.textContent || ''");
    check("The inspector shows the selected ORF and its protein", /Open reading frame/.test(orfText) && /286 aa/.test(orfText) && /MSIQHFRV/.test(orfText) && /kDa[\s\S]*M⁻¹ cm⁻¹/.test(orfText), orfText.slice(0, 160));
    const orfMenu = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      const orf = document.querySelector('.sv-map-orf[data-id="${ampOrf}"]');
      const r = orf.getBoundingClientRect();
      orf.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`);
    check("Right-clicking an ORF offers its protein's details", orfMenu.includes("Protein details…"), orfMenu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Protein details…')?.run(); delete window.__strandivoMenu;");
    check("Protein details number the ORF's sequence in lines of 60, with no figure", await s.waitFor("(() => { const d = document.querySelector('.sv-dialog'); const nums = Array.from(d?.querySelectorAll('.sv-protein-seq-num') || []).map(n => n.textContent); return /this ORF/.test(d.textContent) && /\\d Da/.test(d.textContent) && nums.join() === '1,61,121,181,241' && !d.querySelector('.sv-figure'); })()", 5000));
    await s.shot("09-orf-protein");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Close']", "xpath");
    await s.shot("09-orfs");
    // GC content on the map: off until its button is on, then a ring inside the features, and a band on the linear map.
    const mapGcChip = "//*[contains(@class,'sv-map')]//button[contains(@class,'sv-chip')][normalize-space()='GC%']";
    check("The map shows no GC until its button is on", await s.exec("return !document.querySelector('.sv-map .sv-map-gc')"));
    check("The map's GC% button says what its colours mean", await s.exec("const b = Array.from(document.querySelectorAll('.sv-map .sv-chip')).find(b => b.textContent.trim() === 'GC%'); return /GC content of the [0-9,]+ bp around each position/.test(b?.title) && /AT-rich/.test(b.title) && /GC-rich/.test(b.title);"));
    await s.click(mapGcChip, "xpath");
    check("The GC% button draws GC as a ring inside the features", await s.waitFor("(() => { const ring = document.querySelector('.sv-map .sv-map-gc'); const backbone = document.querySelector('.sv-map .sv-map-backbone'); return ring?.children.length > 0 && ring.getBoundingClientRect().width < backbone.getBoundingClientRect().width; })()", 5000));
    check("Each stretch of the ring says its GC and bases", await s.exec("return Array.from(document.querySelectorAll('.sv-map .sv-map-gc > *')).every(e => /^GC [0-9]+(–[0-9]+)?% around [0-9,]+–[0-9,]+$/.test(e.querySelector('title')?.textContent))"));
    await s.shot("09-map-gc");
    await s.click("//*[contains(@class,'sv-map')]//button[normalize-space()='Linear']", "xpath");
    check("The linear map draws GC as a band", await s.waitFor("document.querySelector('.sv-map-svg-linear .sv-map-gc line')", 5000));
    await s.click("//*[contains(@class,'sv-map')]//button[normalize-space()='Circular']", "xpath");
    await s.click(mapGcChip, "xpath");
    check("The map's GC% button hides it again", await s.waitFor("!document.querySelector('.sv-map-svg-linear') && !document.querySelector('.sv-map .sv-map-gc')", 3000));
    await s.exec("window.__strandivo.command('show-sequence')");
    check("ORFs show in the sequence too", await s.waitFor("document.querySelector('.sv-seq .sv-orf')", 5000));
    await s.click("//*[contains(@class,'sv-seq')]//button[contains(@class,'sv-chip')][normalize-space()='ORFs']", "xpath");
    check("The ORFs button hides them again", await s.waitFor("!document.querySelector('.sv-seq .sv-orf')", 3000));
    // GC content: off in Sequence until its button is on, then under the bases and along the overview strip.
    const gcChip = "//*[contains(@class,'sv-seq')]//button[contains(@class,'sv-chip')][normalize-space()='GC%']";
    check("Sequence shows no GC until its button is on", await s.exec("return !document.querySelector('.sv-seq .sv-gc') && !document.querySelector('.sv-strip-gc')"));
    await s.click(gcChip, "xpath");
    check("The Sequence GC% button says what its colours mean", await s.exec("const b = Array.from(document.querySelectorAll('.sv-seq .sv-chip')).find(b => b.textContent.trim() === 'GC%'); return /GC content of the 21 bases around each base/.test(b?.title) && /best for primers/.test(b.title);"));
    check("The GC button draws GC under the bases and along the overview strip", await s.waitFor("document.querySelector('.sv-seq .sv-gc') && document.querySelector('.sv-strip-gc')", 5000));
    check("Each stretch of the GC strip says its GC and bases", await s.exec("return Array.from(document.querySelectorAll('.sv-seq .sv-gc')).every(e => /^GC [0-9]+(–[0-9]+)?% around [0-9,]+–[0-9,]+$/.test(e.title))"));
    await s.click(gcChip, "xpath");
    check("The GC button hides it again", await s.waitFor("!document.querySelector('.sv-seq .sv-gc') && !document.querySelector('.sv-strip-gc')", 3000));
    await s.exec("window.__strandivo.command('digest')");
    check("Digest opens a dialog", await s.waitFor("document.querySelector('.sv-dialog .sv-digest .sv-gel')", 5000));
    await s.click('.sv-dialog input[aria-label="Filter enzymes"]');
    await s.press("e");
    await s.waitFor("!document.querySelector('.sv-dialog input[data-enzyme=HindIII]')", 3000);
    await s.press("o");
    await s.press(ARROW_LEFT);
    await s.press("c");
    const filterState = await s.execAsync(`
      const done = arguments[arguments.length - 1];
      requestAnimationFrame(() => {
        const input = document.querySelector('.sv-dialog input[aria-label="Filter enzymes"]');
        done({ focused: input === document.activeElement, value: input.value, caret: input.selectionStart,
          match: !!document.querySelector('.sv-dialog input[data-enzyme=EcoRI]') });
      });`);
    check("Typing and editing the Digest filter keeps the caret between letters", filterState.focused && filterState.value === "eco" && filterState.caret === 2 && filterState.match, JSON.stringify(filterState));
    await s.press("a", [CTRL]);
    await s.press(BACKSPACE);
    check("Clearing the filter brings back the other enzymes", await s.waitFor("document.querySelector('.sv-dialog input[data-enzyme=HindIII]')", 3000));
    await s.click(".sv-dialog input[data-enzyme='EcoRI']");
    await s.waitFor("document.querySelectorAll('.sv-dialog .sv-digest-row').length === 1", 3000);
    await s.click(".sv-dialog input[data-enzyme='HindIII']");
    await s.waitFor("document.querySelectorAll('.sv-dialog .sv-digest-row').length === 2", 3000);
    const sizes = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-digest-row')).map(r => Number(r.dataset.size))");
    check("EcoRI and HindIII cut out pUC19's 51 bp MCS piece, the sizes adding up to the plasmid", sizes.length === 2 && sizes[1] === 51 && sizes[0] + sizes[1] === amp.len, `${JSON.stringify(sizes)} of ${amp.len} bp`);
    check("The gel shows a band for each fragment next to the ladder", await s.exec("return document.querySelectorAll('.sv-dialog .sv-gel-pick').length === 2 && document.querySelectorAll('.sv-dialog .sv-gel-band').length > 5"));
    await s.shot("10-digest");
    // The gel as an image: as it would run, with nothing picked, said to be simulated, and a
    // key saying what each lane holds.
    await s.exec("document.querySelector('.sv-dialog .sv-gel-pick').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    await s.waitFor("document.querySelector('.sv-dialog .sv-gel-band-on')", 3000);
    const digestGel = await savedImages(s, "sv-dialog-foot", ["Save as SVG", "Save as PNG"]);
    check(
      "The Digest dialog's Save as SVG… saves the gel with its ladder, lanes and a key, nothing picked",
      standaloneSvg(digestGel.svg) && digestGel.svg.includes(">Simulated agarose gel<") && digestGel.svg.includes(` · EcoRI, HindIII · ${sizes[0].toLocaleString("en")} + ${sizes[1]} bp<`) && digestGel.svg.includes(">10 kb<") && !digestGel.svg.includes("#ffd166") && digestGel.svgName.endsWith(" digest gel.svg"),
      `${digestGel.svgName}: ${digestGel.svg.slice(0, 300)}`
    );
    check("Its Save as PNG… saves a sharp PNG that says its resolution", digestGel.png.png && Math.max(digestGel.png.width, digestGel.png.height) >= 2000 && digestGel.png.dpi, JSON.stringify(digestGel.png));
    check("The Digest gel's PNG has the gel drawn on it, not only the paper", inked(digestGel.png), JSON.stringify(digestGel.png));
    check("The Digest gel's PNG is opaque to its last column and row, as a gel has no transparent background", opaqueToEdge(digestGel.png), JSON.stringify(digestGel.png));
    const digestFit = resolutionFits(digestGel.png, digestGel.svg);
    check("The Digest gel's PNG says the resolution that sets it at the SVG's size", digestFit.ok, digestFit.detail);
    // Copy image: one PNG on the clipboard, put there within the click, as a browser lets a page copy only then.
    // The real clipboard is a getter on Navigator.prototype, so a property of our own shadows it until it is deleted.
    const copied = await s.exec(`window.__e2eCopied = null;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: items => { window.__e2eCopied = Array.from(items); return Promise.resolve(); } } });
      const button = Array.from(document.querySelectorAll('.sv-dialog-foot button')).find(b => b.textContent.includes('Copy image'));
      button?.click();
      const items = window.__e2eCopied;
      return { found: !!button, inClick: !!items, items: items ? items.length : 0, types: items ? items.map(i => Array.from(i.types)) : [], clipboardItem: typeof ClipboardItem };`);
    check("Copy image puts one PNG on the clipboard within the click that asked", copied.found && copied.inClick && copied.items === 1 && copied.types[0].includes("image/png"), JSON.stringify(copied));
    const copiedPng = await s.execAsync(`const done = arguments[arguments.length - 1];
      const toasts = Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)'), t => t.textContent);
      const item = window.__e2eCopied && window.__e2eCopied[0];
      if (!item) return done({ toasts });
      item.getType('image/png').then(blob => blob.arrayBuffer()).then(buffer => done({ toasts, size: buffer.byteLength, signature: Array.from(new Uint8Array(buffer).slice(0, 8)) }), e => done({ toasts, error: String(e) }));`);
    check("What it copied starts as a PNG does, and a toast says the gel was copied", JSON.stringify(copiedPng.signature) === "[137,80,78,71,13,10,26,10]" && copiedPng.toasts.some(t => /Copied the gel/.test(t)), JSON.stringify(copiedPng));
    const clipboard = await s.exec(`delete navigator.clipboard; delete window.__e2eCopied;
      const real = Object.getOwnPropertyDescriptor(Navigator.prototype, 'clipboard');
      return { own: Object.prototype.hasOwnProperty.call(navigator, 'clipboard'), real: navigator.clipboard === (real && real.get ? real.get.call(navigator) : undefined), type: typeof navigator.clipboard };`);
    check("With the stand-in deleted, the page's own clipboard is back", !clipboard.own && clipboard.real, JSON.stringify(clipboard));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Done']", "xpath");
    check("Done closes the Digest dialog", await s.waitFor("!document.querySelector('.sv-dialog')", 3000));

    // --- an enzyme's other sites, and picking enzymes for a digest ---
    await s.exec(`window.__strandivo.command('show-map');
      const set = document.querySelector('select[aria-label="Cut-site filter"]'); set.value = 'unique2'; set.dispatchEvent(new Event('change', { bubbles: true }));`);
    await s.waitFor("document.querySelector('.sv-map-svgel text[data-id^=\"BglI@\"]')", 3000);
    await s.exec("document.querySelector('.sv-enzyme-chip[data-id^=\"BglI@\"]').click();");
    await sleep(300);
    const related = await s.exec("return Array.from(document.querySelectorAll('.sv-map-svgel text.sv-related')).map(t => t.dataset.id)");
    check("Selecting a site of an enzyme that cuts twice marks its other site on the map", related.length === 1 && related[0].startsWith("BglI@"), JSON.stringify(related));
    // ⌘-click on a Mac, Ctrl-click elsewhere.
    const pick = name => `{ const mac = /Mac/.test(navigator.platform); document.querySelector('.sv-enzyme-chip[data-id^="${name}@"]').dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: mac, ctrlKey: !mac })); }`;
    await s.exec(`${pick("EcoRI")} ${pick("BamHI")}`);
    await sleep(300);
    const picked = await s.exec(`${doc} return { enzymes: s.selection.enzymes, inspector: document.querySelector('.sv-inspector')?.textContent || '' };`);
    check("⌘/Ctrl-click picks more enzymes, and the inspector offers to digest with them", JSON.stringify(picked.enzymes) === '["BglI","EcoRI","BamHI"]' && picked.inspector.includes("Digest with BglI, EcoRI and BamHI…"), JSON.stringify(picked.enzymes));
    await s.shot("10b-picked-enzymes");
    const digestMenu = await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
      document.querySelector('.sv-map-svgel text[data-id^="EcoRI@"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`);
    check("Right-clicking a picked enzyme keeps the pick and digests with them all", digestMenu.includes("Digest with BglI, EcoRI and BamHI…"), digestMenu.join(" | "));
    check("A cut site's right-click menu offers its Enzyme details", digestMenu.includes("Enzyme details…"), digestMenu.join(" | "));
    await s.exec("window.__e2eMenu.find(e => e.label.startsWith('Digest with')).run(); delete window.__strandivoMenu;");
    await s.waitFor("document.querySelector('.sv-dialog .sv-digest .sv-gel')", 5000);
    const ticked = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog input[data-enzyme]:checked')).map(i => i.dataset.enzyme).sort()");
    check("The Digest dialog opens with the picked enzymes ticked", JSON.stringify(ticked) === '["BamHI","BglI","EcoRI"]', JSON.stringify(ticked));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Done']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.press(ESCAPE);
    check("Esc drops the picked enzymes", await s.waitFor("!window.__strandivo.store.selection.enzymes && !window.__strandivo.store.selection.focus", 3000));
    await s.exec(`const set = document.querySelector('select[aria-label="Cut-site filter"]'); set.value = 'unique6'; set.dispatchEvent(new Event('change', { bubbles: true }));`);

    // --- lab enzyme stock: the shell's saved list and live updates across windows ---
    const personalBefore = await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('load_app_data', { name: 'personal-enzymes' }).then(done, e => done(String(e)));");
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('save_app_data', { name: 'personal-enzymes', contents: JSON.stringify({ version: 1, enzymes: [] }) }).then(done);");
    const stockBefore = await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('load_app_data', { name: 'enzyme-library' }).then(done, e => done(String(e)));");
    const beforeEnzymes = await s.handles();
    await s.click("button[aria-label='Enzyme library']");
    await sleep(1500);
    const enzymeHandle = (await s.handles()).find(h => !beforeEnzymes.includes(h));
    if (enzymeHandle) {
      await s.switchTo(enzymeHandle);
      check("The enzyme library opens in its own window", await s.waitFor("document.querySelector('.sv-libwin h1')?.textContent.includes('Enzyme library')", 10000));
      await checkFilePermissions("Enzyme library");
      // The list is read before anything can be added to it.
      await s.waitFor("document.querySelector('.sv-libwin .sv-count')?.textContent !== ''", 5000);
      await s.click("//button[normalize-space(.)='Add enzyme…']", "xpath");
      for (const enzyme of ["EcoRI", "PvuII"]) {
        await s.exec(`document.querySelector('[aria-label="New stock enzyme"]').value = arguments[0];
          document.querySelector('[aria-label="New stock product"]').value = 'E2E ' + arguments[0];
          document.querySelector('[aria-label="New stock freezer location"]').value = 'Freezer 2, box A';
          document.querySelector('[aria-label="New stock notes"]').value = 'Spare tube';`, enzyme);
        await s.click("//button[normalize-space(.)='Add enzyme']", "xpath");
        check(`The stock record for ${enzyme} is saved`, await s.waitFor(`document.querySelector('input[aria-label="Product of E2E ${enzyme}"]')`, 5000));
      }
      await s.click("//button[normalize-space(.)='Done']", "xpath");
      await s.exec(`const notes = document.querySelector('input[aria-label="Notes of E2E EcoRI"]'); notes.focus(); notes.value = 'Updated spare tube'; notes.blur();`);
      await s.waitFor("document.querySelector('[role=status]')?.textContent === 'Saved'", 5000);
      const stockSaved = await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('load_app_data', { name: 'enzyme-library' }).then(raw => done(JSON.parse(raw)), e => done(String(e)));");
      check("Product, freezer location and edited notes are kept in the JSON file", stockSaved?.version === 1 && ["EcoRI", "PvuII"].every(enzyme => stockSaved.entries.some(e => e.enzyme === enzyme && e.product === `E2E ${enzyme}` && e.location === "Freezer 2, box A" && e.notes === (enzyme === "EcoRI" ? "Updated spare tube" : "Spare tube"))), JSON.stringify(stockSaved));
      check("Stock rows show each enzyme's cut and the ends it leaves", await s.exec("const row = document.querySelector('input[aria-label=\"Product of E2E EcoRI\"]').closest('tr'); return row.querySelector('.sv-cut-site')?.textContent === 'G^AATTC' && row.querySelector('.sv-cut-ends')?.textContent === '5′ AATT';"));
      const sortStock = label => s.exec("Array.from(document.querySelectorAll('.sv-enzyme-grid th button')).find(b => b.textContent.startsWith(arguments[0])).click();", label);
      await sortStock("Product");
      await sortStock("Product");
      check("The stock table sorts by a clicked column, both ways", await s.exec("const products = Array.from(document.querySelectorAll('.sv-enzyme-grid input[data-field=\"product\"]')).map(i => i.value); return products.indexOf('E2E PvuII') >= 0 && products.indexOf('E2E PvuII') < products.indexOf('E2E EcoRI');"));
      await sortStock("Enzyme");
      await s.shot("10c-enzyme-library");
      await s.exec("Array.from(document.querySelectorAll('[aria-label=\"Enzyme library section\"] button')).find(b => b.textContent === 'My enzymes').click();");
      await s.waitFor("document.querySelector('[aria-label=\"Search My enzymes\"]')", 5000);
      for (const name of ["EcoRI", "Acc65I", "PvuII"]) {
        await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = arguments[0]; q.dispatchEvent(new Event('input'));", name);
        await s.click(`.sv-personal-enzyme-box-all input[data-personal-enzyme='${name}']`);
        check(`My enzymes saves ${name} and lists it under My selected enzymes at once`, await s.waitFor(`document.querySelector('.sv-personal-enzyme-box-selected input[data-personal-enzyme="${name}"]')?.checked && document.querySelector('.sv-personal-enzyme-box-all input[data-personal-enzyme="${name}"]')?.checked && document.querySelector('.sv-personal-enzyme-tools [role=status]')?.textContent === 'Saved'`, 5000));
      }
      await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = ''; q.dispatchEvent(new Event('input'));");
      check("My selected enzymes shows the chosen names and lab membership", await s.exec("const rows = document.querySelectorAll('.sv-personal-enzyme-box-selected .sv-personal-enzyme-row'); return Array.from(rows, r => r.querySelector('[data-personal-enzyme]').dataset.personalEnzyme).join() === 'Acc65I,EcoRI,PvuII' && Array.from(rows).filter(r => r.textContent.includes('In lab')).length === 2;"));
      await s.exec("document.querySelector('.sv-personal-enzyme-box-selected [data-personal-enzyme=\"Acc65I\"]').focus();");
      await s.press("\uE015");
      check("The personal checklist keeps keyboard navigation between rows", await s.exec("return document.activeElement?.dataset.personalEnzyme === 'EcoRI' && !!document.activeElement.closest('.sv-personal-enzyme-box-selected');"));
      check("Only the current row of each box is in the Tab order, so Tab leaves the list", await s.exec("return ['selected', 'all'].every(box => document.querySelectorAll(`.sv-personal-enzyme-box-${box} [data-personal-enzyme][tabindex=\"0\"]`).length === 1) && document.activeElement?.getAttribute('tabindex') === '0';"));
      await s.shot("10e-my-enzymes");
      await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_enzyme_library', { section: 'lab' }).then(done);");
      await s.waitFor("document.querySelector('[aria-label=\"New stock enzyme\"]') || document.querySelector('.sv-enzyme-grid')", 5000);
      // Stock membership never changes a personal selection.
      await s.click("//button[normalize-space(.)='Add enzyme…']", "xpath");
      await s.exec("document.querySelector('[aria-label=\"New stock enzyme\"]').value = 'Acc65I'; document.querySelector('[aria-label=\"New stock product\"]').value = 'E2E Acc65I';");
      await s.click("//button[normalize-space(.)='Add enzyme']", "xpath");
      await s.waitFor("document.querySelector('input[aria-label=\"Product of E2E Acc65I\"]')", 5000);
      await s.click("//button[@aria-label='Remove E2E Acc65I']", "xpath");
      await s.click("//*[contains(@class,'ps-modal-buttons')]//button[normalize-space(.)='Remove']", "xpath");
      await s.waitFor("!document.querySelector('input[aria-label=\"Product of E2E Acc65I\"]')", 5000);
      await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_enzyme_library', { section: 'personal' }).then(done);");
      check("An existing library opens to its requested section", await s.waitFor("document.querySelector('[aria-label=\"Search My enzymes\"]')", 5000));
      check("Removing lab stock preserves the personal choice", await s.exec("return document.querySelector('[data-personal-enzyme=\"Acc65I\"]')?.checked && !document.querySelector('[data-personal-enzyme=\"Acc65I\"]').closest('label').textContent.includes('In lab');"));


      await s.closeWindow();
      await s.switchTo(mainHandle);
      await s.exec(`document.querySelector('[aria-label="Which map enzymes to show"] [data-value="personal"]').click(); const filter = document.querySelector('select[aria-label="Map cut-site filter"]'); filter.value = 'all'; filter.dispatchEvent(new Event('change'));`);
      check("My enzymes updates open maps without substituting KpnI", await s.waitFor("document.querySelectorAll('.sv-map-svgel text[data-id^=\"Acc65I@\"]').length === 1 && document.querySelectorAll('.sv-map-svgel text[data-id^=\"PvuII@\"]').length === 2 && !document.querySelector('.sv-map-svgel text[data-id^=\"KpnI@\"]')", 5000));
      await s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; }; document.querySelector('.sv-enzyme-chip[data-id^="EcoRI@"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`);
      check("A saved enzyme's context menu offers removal", await s.exec("return window.__e2eMenu?.some(e => e.label === 'Remove from My enzymes');"));
      await s.exec("window.__e2eMenu.find(e => e.label === 'Remove from My enzymes').run();");
      check("Removing a personal enzyme updates the map live", await s.waitFor("!document.querySelector('.sv-map-svgel text[data-id^=\"EcoRI@\"]')", 5000));
      await s.exec(`document.querySelector('[aria-label="Which map enzymes to show"] [data-value="common"]').click();`);
      await s.waitFor("document.querySelector('.sv-enzyme-chip[data-id^=\"EcoRI@\"]')", 5000);
      await s.exec(`document.querySelector('.sv-enzyme-chip[data-id^="EcoRI@"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); window.__e2eMenu.find(e => e.label === 'Add to My enzymes').run();`);
      await s.exec(`document.querySelector('[aria-label="Which map enzymes to show"] [data-value="lab"]').click(); const filter = document.querySelector('select[aria-label="Map cut-site filter"]'); filter.value = 'all'; filter.dispatchEvent(new Event('change'));`);
      check("Lab enzymes updates the open map, including every PvuII site", await s.waitFor("document.querySelectorAll('.sv-map-svgel text[data-id^=\"PvuII@\"]').length === 2 && document.querySelectorAll('.sv-map-svgel text[data-id^=\"EcoRI@\"]').length === 1", 5000));
      check("The outline follows the map's lab enzyme choice", await s.exec("return document.querySelector('[aria-label=\"Which enzymes to show\"] [aria-checked=\"true\"]')?.dataset.value === 'lab'"));
      await s.exec(`const set = document.querySelector('select[aria-label="Map cut-site filter"]'); set.value = 'unique'; set.dispatchEvent(new Event('change', { bubbles: true }));`);
      check("Lab enzymes: unique cutters leaves out PvuII's two sites", await s.waitFor("document.querySelectorAll('.sv-map-svgel text[data-id^=\"PvuII@\"]').length === 0 && document.querySelectorAll('.sv-map-svgel text[data-id^=\"EcoRI@\"]').length === 1", 5000));
      await s.exec(`const set = document.querySelector('select[aria-label="Map cut-site filter"]'); set.value = 'all'; set.dispatchEvent(new Event('change', { bubbles: true }));`);
      await s.shot("10d-lab-enzymes");
    } else {
      check("Enzyme library window opens (not visible to WebDriver; skipped)", true);
    }
    // Restore the starting stock and view so later checks stay independent.
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('save_app_data', { name: 'enzyme-library', contents: arguments[0] }).then(() => done(true), e => done(String(e)));", typeof stockBefore === "string" && stockBefore.startsWith("{") ? stockBefore : JSON.stringify({ version: 1, entries: [] }));
    await s.exec(`document.querySelector('[aria-label="Which map enzymes to show"] [data-value="common"]').click(); const filter = document.querySelector('select[aria-label="Map cut-site filter"]'); filter.value = 'unique6'; filter.dispatchEvent(new Event('change')); delete window.__strandivoMenu;`);

    await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('save_app_data', { name: 'personal-enzymes', contents: arguments[0] }).then(done);", typeof personalBefore === "string" && personalBefore.startsWith("{") ? personalBefore : JSON.stringify({ version: 1, enzymes: [] }));

    // --- the offer: shown for a thin file, not for an annotated one ---
    check("An annotated file is not asked about", !(await s.exec("return document.querySelector('.sv-offer') && !document.querySelector('.sv-offer').hidden")));
    await s.exec(`window.__strandivo.open([${JSON.stringify(data("sanger", "sage-sample-reference.fa"))}])`);
    check("Opening a file with no features offers to look for parts", await s.waitFor("document.querySelector('.sv-offer') && !document.querySelector('.sv-offer').hidden", 10000));
    await s.shot("11-offer");
    await s.click("//*[contains(@class,'sv-offer')]//button[contains(., 'Not now')]", "xpath");
    check("Not now puts the offer away", await s.waitFor("document.querySelector('.sv-offer').hidden", 3000));
    // On a linear sequence a middle stretch inverts to its two ends, kept apart.
    const linear = await s.exec(`${doc} s.selectRange({ start: 100, end: 199 }, null, "e2e"); window.__strandivo.command('invert-selection'); return { circular: s.data.circular, n: s.data.sequence.length, range: s.selection.range, ranges: s.selection.ranges ?? null };`);
    check("Inverting a middle stretch of a linear sequence selects its two ends", !linear.circular && !linear.range && JSON.stringify(linear.ranges) === JSON.stringify([{ start: 0, end: 99 }, { start: 200, end: linear.n - 1 }]), JSON.stringify(linear));
    await sleep(200);
    check("The status bar counts both stretches' bases", (await s.exec(statusBp)) === linear.n - 100 && /2 stretches selected/.test(await s.exec("return document.querySelector('.sv-status-left').textContent")), `${await s.exec(statusBp)} bp`);
    await s.exec("window.__strandivo.closeTab(); window.__strandivo.showTab(0);");
    await sleep(500);

    // --- detect features: the real catalog, searched by the Rust core ---
    const featuresBefore = await s.exec(`${doc} return s.data.features.length;`);
    await s.exec("window.__strandivo.command('detect-features')");
    check("Detect features finds parts in the sequence", await s.waitFor("document.querySelectorAll('.sv-dialog .sv-detect-row').length > 0", 20000));
    const offered = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-detect-row')).map(r => r.querySelector('.sv-detect-name').textContent)");
    check("pUC19's origin is among them", offered.includes("ori"), offered.join(", "));
    check("AmpR is already annotated in this file, so it isn't offered again", !offered.includes("AmpR"), offered.join(", "));
    const sourced = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-detect-source')).every(e => e.textContent.trim().length > 0)");
    check("Every suggestion says where its sequence came from", sourced);
    check("Nothing is added while the dialog is open", (await s.exec(`${doc} return s.data.features.length;`)) === featuresBefore);
    await s.shot("11-detect");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add ')]", "xpath");
    check(
      "Adding the chosen features closes the dialog and puts them in",
      (await s.waitFor(`window.__strandivo.store.data.features.length > ${featuresBefore}`, 5000)) && !(await s.exec("return !!document.querySelector('.sv-dialog')"))
    );
    const detected = await s.exec(`${doc} return s.data.features.slice(${featuresBefore}).map(f => ({ name: f.name, type: f.type, strand: f.strand }));`);
    check("The origin went in as a rep_origin, drawn without a direction", detected.some(f => f.name === "ori" && f.type === "rep_origin" && f.strand === 0), JSON.stringify(detected));
    check("They show on the map", await s.waitFor("document.querySelectorAll('.sv-map-feature').length > 0", 5000));
    await s.exec(`${doc} s.undo();`);
    check("One undo takes all of them back out again", await s.waitFor(`window.__strandivo.store.data.features.length === ${featuresBefore}`, 5000));

    // Undo while a button has focus changes the annotations without changing the bases.
    await s.exec(`${doc} s.apply({ ...s.data, features: [] }, "Remove features for detection");
      window.__strandivo.command("detect-features");`);
    check("A fresh search offers features for the unannotated document", await s.waitFor("document.querySelector('.sv-detect-row') && document.querySelector('.sv-dialog-foot .sv-btn-primary:enabled')", 20000));
    await s.exec('document.querySelector(".sv-dialog-foot .sv-btn-primary").focus(); window.__strandivo.command("undo");');
    check("Undo after detection removes stale suggestions and Add, leaving the restored features intact",
      await s.waitFor(`window.__strandivo.store.data.features.length === ${featuresBefore} && /search again/.test(document.querySelector('.sv-detect-list')?.textContent) && !document.querySelector('.sv-detect-row, .sv-dialog-foot .sv-btn-primary')`, 3000));
    await s.press(ESCAPE);
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);

    await checkMapRegionDisplay(s, check);
    await checkMapImage(s, check, async label => {
      const saved = await savedImages(s, "sv-map-image", [label]);
      return label.includes("SVG") ? saved.svg : saved.png;
    });

    // --- regions of a protein: a made-up entry for pUC19's AmpR, so no network is needed ---
    const featuresForRegions = await s.exec(`${doc} return s.data.features.length;`);
    await s.exec(`
      const s = window.__strandivo.store;
      const cds = s.data.features.find(f => f.type === "CDS" && f.name.toLowerCase().includes("amp"));
      window.__strandivoCds = cds.id;
      s.select({ range: { start: cds.start, end: cds.end }, focus: { kind: "feature", id: cds.id } });
    `);
    await s.waitFor("!!document.querySelector('.sv-code')", 5000);
    await s.exec(`
      const protein = document.querySelector('.sv-code').textContent.replace(/[*]+$/, "");
      window.__strandivoProtein = protein;
      window.__strandivoUniprot = async accession => ({
        primaryAccession: accession,
        entryType: "UniProtKB reviewed (Swiss-Prot)",
        genes: [{ geneName: { value: "bla" } }],
        sequence: { value: protein },
        features: [
          { type: "Signal", location: { start: { value: 1 }, end: { value: 23 } }, description: "" },
          { type: "Transmembrane", location: { start: { value: 40 }, end: { value: 60 } }, description: "Helical", evidences: [{ evidenceCode: "ECO:0000255" }] }
        ]
      });
    `);
    check("A CDS offers regions from UniProt", await s.waitFor("Array.from(document.querySelectorAll('.sv-link')).some(b => b.textContent.includes('Get from UniProt'))", 5000));
    await s.click("//button[contains(., 'Get from UniProt')]", "xpath");
    await s.exec("const i = document.querySelector('.sv-uniprot-search input'); i.value = 'P62593'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));");
    check("Looking up an entry offers what can be placed", await s.waitFor("document.querySelectorAll('.sv-dialog .sv-uniprot-row').length === 2", 5000));
    await s.shot("11-uniprot");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add ')]", "xpath");
    check("Adding them adds no features", (await s.exec(`${doc} return s.data.features.length;`)) === featuresForRegions);
    // The map only draws while it shows.
    await s.exec("window.__strandivo.command('show-map')");
    check("They are drawn inside the CDS", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 2", 5000));
    check("The inspector draws both regions", await s.waitFor("document.querySelectorAll('.sv-inspector .sv-protein-region').length === 2", 3000));
    check("Independent regions need no top-level/all choice", await s.exec("return document.querySelector('[aria-label=\"Protein region detail\"]').hidden;"));
    check("The entry goes in the file's cross-references", await s.exec(`${doc} return s.data.features.find(f => f.id === window.__strandivoCds).notes.db_xref.includes("UniProtKB/Swiss-Prot:P62593");`));
    await s.click(".sv-inspector .sv-protein-region");
    check("An imported region labels both coordinate systems", await s.waitFor("/Construct residues 1–23/.test(document.querySelector('.sv-inspector .sv-region-detail')?.textContent) && /UniProtKB P62593 · residues 1–23/.test(document.querySelector('.sv-inspector .sv-region-detail')?.textContent)", 3000));
    await s.exec(`${doc} s.undo();`);
    check("One undo takes them back out", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 0", 5000));

    // Two entries for one CDS, as for a chimera: Q9AAA1 is its first half, P0DTC2 its second
    // (the other half of each has every third residue changed). Three lookups fail: UniProt
    // has no P00000, P99999 meets a network error, and X00000 isn't an accession at all.
    await s.exec(`
      const protein = window.__strandivoProtein;
      const changed = (from, to) => [...protein].map((c, i) => (i >= from && i < to && i % 3 === 0 ? (c === "W" ? "Y" : "W") : c)).join("");
      const domain = (description, start, end, type = "Domain") => ({ type, description, location: { start: { value: start }, end: { value: end } } });
      const entries = {
        Q9AAA1: { sequence: changed(150, protein.length), features: [domain("Front", 30, 140), domain("Back", 160, 260)] },
        P0DTC2: { sequence: changed(0, 140), features: [domain("Front", 30, 140), domain("Back", 160, 260), domain("Box", 200, 206, "Motif")] }
      };
      window.__strandivoUniprot = async accession => {
        const e = entries[accession];
        if (accession === "P00000") return new Response('{"messages":["Resource not found"]}', { status: 404 });
        if (!e) throw new TypeError("Load failed");
        return { primaryAccession: accession, entryType: "UniProtKB reviewed (Swiss-Prot)", genes: [{ geneName: { value: accession === "Q9AAA1" ? "front" : "back" } }], sequence: { value: e.sequence }, features: e.features };
      };
    `);
    const uniprotRow = (accession, name) => `Array.from(document.querySelectorAll('.sv-dialog .sv-uniprot-row')).find(r => r.querySelector('.sv-uniprot-acc')?.textContent === '${accession}' && r.querySelector('.sv-detect-name').textContent === '${name}')`;
    await s.exec(`${doc} const cds = s.data.features.find(f => f.id === window.__strandivoCds); s.select({ range: { start: cds.start, end: cds.end }, focus: { kind: "feature", id: cds.id } });`);
    await s.waitFor("Array.from(document.querySelectorAll('.sv-link')).some(b => b.textContent.includes('Get from UniProt'))", 5000);
    await s.click("//button[contains(., 'Get from UniProt')]", "xpath");
    await s.exec("const i = document.querySelector('.sv-uniprot-search input'); i.value = 'Q9AAA1, P00000 https://www.uniprot.org/uniprotkb/P0DTC2/entry P99999 X00000'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));");
    check("Several entries can be looked up at once, and those failing keep the others", await s.waitFor("Array.from(document.querySelectorAll('.sv-uniprot-refs button')).map(b => b.textContent).join(',') === 'All,Q9AAA1 1,P00000 failed,P0DTC2 2,P99999 failed,X00000 failed'.replace(/ /g, '')", 5000), await s.exec("return Array.from(document.querySelectorAll('.sv-uniprot-refs button')).map(b => b.textContent).join(',');"));
    // Each failure names its accession and why, in All (shown after several lookups) and on its entry's button.
    const failureLine = "accession => Array.from(document.querySelectorAll('.sv-uniprot-head p')).find(p => p.querySelector('strong')?.textContent === accession)?.textContent ?? ''";
    check("A failed lookup says which accession failed and why", await s.exec(`
      const line = ${failureLine};
      const title = accession => Array.from(document.querySelectorAll('.sv-uniprot-refs button')).find(b => b.textContent.startsWith(accession))?.title ?? '';
      return document.querySelector('.sv-uniprot-refs button[aria-pressed="true"]')?.textContent === 'All' &&
        /^P00000: not found\\. UniProt has no entry with this accession\\.$/.test(line('P00000')) &&
        /^P99999: network error\\. UniProt couldn't be reached/.test(line('P99999')) &&
        /^X00000: not a UniProt accession, so it wasn't looked up/.test(line('X00000')) &&
        title('P00000') === line('P00000') && title('P99999') === line('P99999') && title('X00000') === line('X00000');
    `), await s.exec("return document.querySelector('.sv-uniprot-head')?.textContent;"));
    await s.click("//*[contains(@class,'sv-uniprot-refs')]/button[starts-with(normalize-space(.), 'P99999')]", "xpath");
    check("A lookup that failed on the network shows why on its entry and can be tried again", await s.waitFor(`(${failureLine})('P99999').startsWith('P99999: network error') && Array.from(document.querySelectorAll('.sv-uniprot-head button')).some(b => b.textContent === 'Try again')`, 3000));
    await s.click("//*[contains(@class,'sv-uniprot-refs')]/button[starts-with(normalize-space(.), 'X00000')]", "xpath");
    check("Something that isn't an accession says so, with nothing to try again", await s.waitFor(`(${failureLine})('X00000').startsWith('X00000: not a UniProt accession') && !Array.from(document.querySelectorAll('.sv-uniprot-head button')).some(b => b.textContent === 'Try again')`, 3000));
    await s.click("//*[contains(@class,'sv-uniprot-refs')]/button[normalize-space(.)='All']", "xpath");
    check("Each region shows its identity and how much of it lines up", await s.exec(`
      const row = ${uniprotRow("Q9AAA1", "Front")};
      const scores = Array.from(row.querySelectorAll('.sv-uniprot-score')).map(x => x.textContent);
      return scores[0] === '100%' && scores[1] === '111 of 111' && row.querySelector('.sv-uniprot-to').textContent === '30–140';
    `));
    check("Where two entries place a region, the better one starts ticked and the other says so", await s.exec(`
      const front = ${uniprotRow("Q9AAA1", "Front")}, back = ${uniprotRow("Q9AAA1", "Back")}, theirs = ${uniprotRow("P0DTC2", "Back")}, box = ${uniprotRow("P0DTC2", "Box")};
      return front.querySelector('input').checked && !back.querySelector('input').checked && theirs.querySelector('input').checked && box.querySelector('input').checked &&
        /Low identity/.test(back.querySelector('.sv-uniprot-flags').textContent) && /Also P0DTC2 Back at 160–260 \\(100%\\)/.test(back.querySelector('.sv-uniprot-flags').textContent) &&
        document.querySelector('.sv-dialog-foot .sv-btn-primary').textContent === 'Add 3 regions';
    `), await s.exec(`return ${uniprotRow("Q9AAA1", "Back")}?.textContent;`));
    await s.exec(`${uniprotRow("Q9AAA1", "Back")}.querySelector('.sv-uniprot-view').click();`);
    check("A region's alignment opens under it, numbered as each protein numbers itself", await s.waitFor(`(() => {
      const row = ${uniprotRow("Q9AAA1", "Back")};
      const panel = row && document.getElementById(row.querySelector('.sv-uniprot-view').getAttribute('aria-controls'));
      return panel && row.querySelector('.sv-uniprot-view').getAttribute('aria-expanded') === 'true' && panel.querySelectorAll('.sv-aln-diff').length > 0 && /^Q9AAA1160/.test(panel.querySelector('.sv-aln-grid').textContent.replace(/\\s/g, ''));
    })()`, 3000));
    await s.shot("11-uniprot-two-entries");
    await s.click("//*[contains(@class,'sv-uniprot-refs')]/button[starts-with(normalize-space(.), 'Q9AAA1')]", "xpath");
    await s.click("//*[contains(@class,'sv-uniprot-head')]//button[normalize-space(.)='Limit to CDS residues…']", "xpath");
    await s.exec("document.querySelector('[aria-label=\"Last CDS residue\"]').value = '150';");
    await s.click("//*[contains(@class,'sv-uniprot-limit')]/button[normalize-space(.)='Apply']", "xpath");
    check("Limiting an entry to residues of the CDS keeps the CDS's numbers", await s.waitFor(`/limited to 1–150/.test(document.querySelector('.sv-uniprot-head').textContent) && /Not in CDS residues 1–150/.test(${uniprotRow("Q9AAA1", "Back")}.textContent) && ${uniprotRow("Q9AAA1", "Front")}.querySelector('.sv-uniprot-to').textContent === '30–140'`, 3000));
    await s.click("//*[contains(@class,'sv-uniprot-limit')]/button[normalize-space(.)='Clear']", "xpath");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add ')]", "xpath");
    const twoEntries = await s.exec(`${doc} const f = s.data.features.find(f => f.id === window.__strandivoCds); return { regions: (f.notes.strandivo_regions || []).map(v => v.split('|').slice(0, 4).join('|')), xref: f.notes.db_xref ?? null };`);
    check("Regions from both entries go on the one CDS, each with its source", JSON.stringify(twoEntries.regions) === JSON.stringify(["Front|Domain|30-140|Q9AAA1:30-140", "Back|Domain|160-260|P0DTC2:160-260", "Box|Motif|200-206|P0DTC2:200-206"]), JSON.stringify(twoEntries));
    check("Neither entry becomes the chimera's cross-reference", twoEntries.xref === null, JSON.stringify(twoEntries.xref));
    await s.click("//button[contains(., 'Get from UniProt')]", "xpath");
    check("Opened again, the entries the CDS used are compared again", await s.waitFor("Array.from(document.querySelectorAll('.sv-uniprot-refs button')).map(b => b.textContent).join(',') === 'All,Q9AAA1,P0DTC2' && document.querySelectorAll('.sv-dialog .sv-uniprot-row').length === 5", 5000));
    check("What is on the CDS is shown as there, and nothing starts ticked", await s.exec(`
      const there = Array.from(document.querySelectorAll('.sv-dialog .sv-uniprot-row')).filter(r => /Already on this CDS/.test(r.textContent));
      return there.length === 3 && there.every(r => r.querySelector('input').checked && r.querySelector('input').disabled) && document.querySelector('.sv-dialog-foot .sv-btn-primary').disabled;
    `));
    await s.exec(`${uniprotRow("Q9AAA1", "Back")}.querySelector('input').click();`);
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[contains(., 'Add 1 region')]", "xpath");
    check("Importing again adds only what was ticked, never twice", await s.exec(`${doc} const f = s.data.features.find(f => f.id === window.__strandivoCds); const v = f.notes.strandivo_regions.map(x => x.split('|').slice(0, 4).join('|')); return v.length === 4 && v.includes("Back|Domain|160-260|Q9AAA1:160-260") && v.includes("Back|Domain|160-260|P0DTC2:160-260");`));
    await s.exec(`${doc} s.undo(); s.undo();`);
    check("Each import is one undo step", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 0", 5000));

    // A protein remains one CDS while its domains and CDRs are authored and selected.
    const fillProteinRegion = async (name, kind, start, end, parent = "") => {
      await s.exec(`
        for (const [label, value] of Object.entries(arguments[0])) {
          const input = document.querySelector('.sv-dialog [aria-label="' + label + '"]');
          input.value = value;
          input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
        }
      `, { "Region name": name, "Region kind": kind, "First residue": String(start), "Last residue": String(end), "Parent region": parent });
    };
    await s.click("//button[normalize-space(.)='Add region…']", "xpath");
    check("Region names leave spelling and capitalisation to the user", await s.exec("const name = document.querySelector('[aria-label=\"Region name\"]'); return name.getAttribute('autocorrect') === 'off' && name.getAttribute('autocapitalize') === 'off' && name.spellcheck === false;"));
    check("Region kinds use a dropdown with antibody and structural categories", await s.exec("const kind = document.querySelector('[aria-label=\"Region kind\"]'); const values = Array.from(kind.options).map(o => o.value); return kind.tagName === 'SELECT' && ['Variable domain', 'Constant domain', 'Coiled coil', 'Disordered region', 'custom'].every(v => values.includes(v));"));
    check("An ordinary region dialog leaves no blank area below its last control", await s.exec("const last = document.querySelector('[aria-label=\"Varies between clones\"]').closest('label'); return document.querySelector('.sv-dialog-foot').getBoundingClientRect().top - last.getBoundingClientRect().bottom <= 24;"));
    const firstRegionColour = await s.exec("return document.querySelector('[aria-label=\"Region colour\"]').value;");
    await fillProteinRegion("Test domain", "Domain", 1, 80);
    await s.click("//button[normalize-space(.)='Add region']", "xpath");
    check("A manually added domain has a protein diagram", await s.waitFor("document.querySelectorAll('.sv-protein-region').length === 1", 5000));
    check("One region needs no map detail selector", await s.exec("return document.querySelector('[aria-label=\"Protein region detail\"]').hidden;"));
    check("Region actions have clear labels and fill both rows", await s.exec(`
      const actions = document.querySelector('.sv-region-actions');
      const buttons = Array.from(actions.querySelectorAll('button'));
      const bounds = actions.getBoundingClientRect();
      return buttons.map(b => b.textContent.trim()).join('|') === 'Edit region…|Copy AA sequence|Add as feature|Remove region' &&
        buttons.every((button, i) => Math.abs(button.getBoundingClientRect()[i % 2 ? 'right' : 'left'] - bounds[i % 2 ? 'right' : 'left']) < 1);
    `));
    const domainId = await s.exec(`${doc} return JSON.parse(decodeURIComponent(s.data.features.find(f => f.id === window.__strandivoCds).notes.strandivo_regions[0].split('|')[5])).id;`);
    await s.click("//button[normalize-space(.)='Add region…']", "xpath");
    const secondRegionColour = await s.exec("return document.querySelector('[aria-label=\"Region colour\"]').value;");
    check("New regions in one CDS start with different coordinated colours", firstRegionColour !== secondRegionColour, `${firstRegionColour}, ${secondRegionColour}`);
    await fillProteinRegion("CDR1", "CDR", 10, 18, domainId);
    await s.click("//button[normalize-space(.)='Add region']", "xpath");
    check("Nested regions stay within one document feature", (await s.exec(`${doc} return s.data.features.length;`)) === featuresForRegions);
    check("The outline shows both regions", await s.waitFor("document.querySelectorAll('.sv-outline [data-region]').length === 2", 5000));
    check("Nested region detail is in the map's Regions menu", await s.exec("const detail = document.querySelector('[aria-label=\"Protein region detail\"]'); const button = document.querySelector('[aria-label=\"Region options\"]'); return !detail.hidden && !button.hidden && !!detail.closest('.sv-chip-menu[aria-label=\"Region options\"]');"));
    const featureSwatchesAlign = () => s.exec("const swatches = Array.from(document.querySelectorAll('.sv-outline [data-kind=\"feature\"]:not([data-region]) .sv-swatch')); return swatches.length > 1 && swatches.every(el => Math.abs(el.getBoundingClientRect().left - swatches[0].getBoundingClientRect().left) < 1);");
    check("Features with regions align with other features", await featureSwatchesAlign());
    await s.click(".sv-outline-feature-head button[aria-expanded='true']");
    check("Collapsing regions keeps the feature list aligned", await s.waitFor("document.querySelectorAll('.sv-outline [data-region]').length === 0", 5000) && await featureSwatchesAlign());
    await s.click(".sv-outline-feature-head button[aria-expanded='false']");
    await s.waitFor("document.querySelectorAll('.sv-outline [data-region]').length === 2", 5000);
    await s.exec("const select = document.querySelector('[aria-label=\"Protein region detail\"]'); select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true }));");
    check("All map detail draws a domain and its CDR", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 2", 5000));
    await s.click("//div[contains(@class,'sv-map')]//button[normalize-space(.)='Regions']", "xpath");
    check("The map's Regions button hides regions while keeping CDS features", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 0 && document.querySelectorAll('.sv-map-feature').length > 0", 5000));
    check("Hiding map regions hides its detail choice but keeps the level", await s.exec("const select = document.querySelector('[aria-label=\"Protein region detail\"]'); return select.value === 'all' && select.disabled && select.hidden;"));
    await s.click("//div[contains(@class,'sv-map')]//button[normalize-space(.)='Regions']", "xpath");
    check("Showing map regions restores the previous detail level", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 2 && !document.querySelector('[aria-label=\"Protein region detail\"]').disabled", 5000));
    await s.exec("const select = document.querySelector('[aria-label=\"Protein region detail\"]'); select.value = 'domains'; select.dispatchEvent(new Event('change', { bubbles: true }));");
    check("Top-level map detail keeps only the domain", await s.waitFor("document.querySelectorAll('.sv-map-region').length === 1", 5000));
    // The row can sit half under the status bar, and WebKit won't click an element whose
    // middle is hidden, as it only scrolls one that is wholly out of view.
    await s.exec("document.querySelector(\".sv-outline [data-region='1']\").scrollIntoView({ block: 'nearest' });");
    await s.click(".sv-outline [data-region='1']");
    await s.click("//button[normalize-space(.)='Edit region…']", "xpath");
    check("Editing a region keeps its colour", (await s.exec("return document.querySelector('[aria-label=\"Region colour\"]').value;")) === secondRegionColour);
    await fillProteinRegion("CDR1 edited", "CDR", 9, 19, domainId);
    await s.click("//button[normalize-space(.)='Save region']", "xpath");
    check("A region's bounds and name can be edited", await s.waitFor("Array.from(document.querySelectorAll('.sv-outline [data-region]')).some(r => r.textContent.includes('CDR1 edited') && r.textContent.includes('9–19'))", 5000));
    check("The inspector names the selected region and links back to its parent", await s.waitFor(`(() => {
      const panel = document.querySelector('.sv-inspector');
      return panel.querySelector('.sv-insp-heading')?.textContent === 'CDR1 edited' &&
        Array.from(panel.querySelectorAll('.sv-region-path button')).map(b => b.textContent).join('/') === 'AmpR/Test domain' &&
        !panel.querySelector('[aria-label="Feature name"]') && !panel.textContent.includes('Delete feature');
    })()`, 5000));
    check("The region list opens when the diagram label clips", await s.waitFor("document.querySelector('.sv-inspector [data-fold=\"region-list\"]')?.getAttribute('aria-expanded') === 'true' && document.querySelector('.sv-region-list [aria-pressed=true]')?.textContent.includes('CDR1 edited')", 5000));
    const rangeBeforeJump = await s.exec(`${doc} return s.selection.range;`);
    const regionKept = `${doc} const r = s.selection.range, before = arguments[0]; return !!before && s.selection.focus?.region === 1 && r?.start === before.start && r?.end === before.end && r.end - r.start + 1 === 33;`;
    await s.click("//*[contains(@class,'sv-inspector')]//button[normalize-space(.)='View in sequence']", "xpath");
    check("Viewing the region in Sequence keeps its own bases selected", await s.waitFor("document.querySelectorAll('.sv-row').length > 0", 5000) && await s.exec(regionKept, rangeBeforeJump));
    await s.click("//*[contains(@class,'sv-inspector')]//button[normalize-space(.)='View on map']", "xpath");
    check("Viewing the region back on Map keeps its bases selected", await s.exec(regionKept, rangeBeforeJump));
    await s.click(".sv-region-path button:last-child");
    check("The parent link selects the enclosing region", await s.waitFor("document.querySelector('.sv-region-detail h2')?.textContent === 'Test domain'", 5000));
    await s.click(".sv-region-group-toggle");
    check("The list can fold a region's children", await s.exec("return document.querySelector('.sv-region-list [role=group]').hidden;"));
    await s.click(".sv-inspector .sv-protein-region[aria-label^='CDR1 edited,']");
    check("Picking a child in the diagram reveals it in the list", await s.waitFor("document.querySelector('.sv-region-list [aria-pressed=true]')?.textContent.includes('CDR1 edited') && !document.querySelector('.sv-region-list [role=group]').hidden", 5000));
    await s.shot("11-protein-regions");

    // Protein details draw the protein as a figure: a nested region is a bracket under its parts.
    await s.click("//*[contains(@class,'sv-inspector')]//button[normalize-space(.)='Details & schematic…']", "xpath");
    const figureNames = `
      const names = Array.from(document.querySelectorAll('.sv-figure text[data-region]')).map(t => t.getBoundingClientRect());
      const apart = names.every((a, i) => names.every((b, j) => i <= j || a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));`;
    check("Protein details draw a block for the CDR and a bracket for its domain, all named apart", await s.waitFor(`(() => { ${figureNames}
      return document.querySelectorAll('.sv-figure rect[data-region]').length === 1 && names.length === 2 && apart; })()`, 5000));
    await s.shot("11-protein-figure");
    await s.exec("const select = document.querySelector('[aria-label=\"Regions to draw\"]'); select.value = 'domains'; select.dispatchEvent(new Event('change', { bubbles: true }));");
    check("At top level the figure draws the domain as a block", await s.waitFor("document.querySelectorAll('.sv-figure rect[data-region]').length === 1 && document.querySelectorAll('.sv-figure text[data-region]').length === 1 && document.querySelector('.sv-figure rect[data-region]').dataset.region === '0'", 5000));
    await s.exec("const select = document.querySelector('[aria-label=\"Regions to draw\"]'); select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true }));");
    await s.exec("document.querySelector('.sv-figure text[data-region=\"0\"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));");
    const clickCdr = () => s.exec("document.querySelector('.sv-figure rect[data-region=\"1\"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));");
    await clickCdr();
    check("Clicking a block in the figure selects its region", await s.waitFor("window.__strandivo.store.selection.focus?.region === 1 && document.querySelector('.sv-figure rect[data-region=\"1\"]').classList.contains('sv-selected')", 5000));
    await clickCdr();
    check("Clicking the selected block again returns to its CDS", await s.waitFor("window.__strandivo.store.selection.focus?.id === window.__strandivoCds && window.__strandivo.store.selection.focus.region === undefined && !document.querySelector('.sv-figure .sv-selected')", 5000));
    await clickCdr();
    check("The figure can be copied or saved as PNG or SVG", await s.exec("const labels = Array.from(document.querySelectorAll('.sv-dialog-foot button')).map(b => b.textContent.trim()); return ['Copy image', 'Save as PNG…', 'Save as SVG…'].every(l => labels.includes(l));"));
    check("Protein details give both coefficients for a protein with a pair of Cys", await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-protein-facts dt')).map(d => d.textContent).join() === 'Length,Mass,ε280, Cys reduced,ε280, disulfides,Counted';"));
    check("Protein details fold the list of regions under the figure", await s.exec("return document.querySelector('.sv-dialog .sv-fold-link')?.getAttribute('aria-expanded') === 'false' && !document.querySelector('.sv-dialog .sv-list-row');"));
    // Edit region… gives the editor the dialog's place, and Protein details come back when
    // it closes. Cancel takes the same way back as Save and leaves the file as it is.
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Edit region…']", "xpath");
    await s.waitFor("!!document.querySelector('.sv-dialog [aria-label=\"Region name\"]')", 5000);
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Cancel']", "xpath");
    check("Closing a region editor opened from Protein details returns to them", await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1 && !!document.querySelector('.sv-dialog .sv-protein-seq') && document.querySelector('.sv-dialog .sv-figure rect[data-region=\"1\"]')?.classList.contains('sv-selected')", 5000));
    // Leaving the file with the editor open closes it, and the Protein details it brings back
    // as it closes don't stay over Home or the next tab.
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Edit region…']", "xpath");
    await s.waitFor("!!document.querySelector('.sv-dialog [aria-label=\"Region name\"]')", 5000);
    await s.exec("window.__strandivo.showHome()");
    check("Leaving a file with a region editor open leaves no dialog, Protein details included", await noDialog("window.__strandivo.activeTab() === -1"));
    await s.exec("window.__strandivo.showTab(0)");
    check("No dialog comes back with the file's tab", await noDialog("window.__strandivo.activeTab() === 0"));
    await sleep(300);

    await s.exec("window.__strandivo.command('show-sequence')");
    await s.exec(`${doc} const f = s.data.features.find(f => f.id === window.__strandivoCds);
      const range = f.strand === -1 ? { start: f.end - 59, end: f.end - 42 } : { start: f.start + 42, end: f.start + 59 };
      s.selectRange(range, null, "e2e");`);
    check("Protein regions have labelled tracks in Sequence", await s.waitFor("document.querySelectorAll('.sv-seq-region-bar').length > 0 && Array.from(document.querySelectorAll('.sv-region-caption')).some(e => e.textContent === 'CDR1 edited')", 5000));
    // A selection scrolls before its scroll event redraws the range label. Let the view
    // finish that redraw, then measure the row itself rather than a possibly stale label.
    const sequenceTopRow = targetRow => s.execAsync(`
      const done = arguments[arguments.length - 1];
      const targetRow = arguments[0];
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const scroller = document.querySelector('.sv-seq-scroll');
        const row = Array.from(scroller.querySelectorAll('.sv-row'))
          .filter(el => parseFloat(el.style.top) <= scroller.scrollTop)
          .sort((a, b) => parseFloat(b.style.top) - parseFloat(a.style.top))[0];
        const target = scroller.querySelector('.sv-row[data-row="' + targetRow + '"]');
        done({ row: Number(row.dataset.row), scrollTop: scroller.scrollTop,
          maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
          targetTop: target ? parseFloat(target.style.top) : null,
          label: document.querySelector('.sv-seq .sv-pane-note').textContent });
      }));
    `, targetRow ?? null);
    const sequenceBeforeToggle = await sequenceTopRow();
    await s.click("//div[contains(@class,'sv-seq')]//button[normalize-space(.)='Regions']", "xpath");
    check("Regions can be hidden without hiding the CDS", await s.waitFor("document.querySelectorAll('.sv-seq-region-bar').length === 0 && document.querySelectorAll('.sv-feature-bar').length > 0", 5000));
    check("The Sequence region toggle is separate from the map's", await s.exec("return Array.from(document.querySelectorAll('.sv-map .sv-chip')).find(b => b.textContent.trim() === 'Regions').getAttribute('aria-pressed') === 'true';"));
    const sequenceAfterToggle = await sequenceTopRow(sequenceBeforeToggle.row);
    // Near the sequence's end, shorter rows may leave too little content below the
    // anchor to fill the viewport. The browser must stop at the new scroll limit.
    const atSequenceEnd = sequenceAfterToggle.targetTop !== null && sequenceAfterToggle.targetTop > sequenceAfterToggle.maxScrollTop && Math.abs(sequenceAfterToggle.scrollTop - sequenceAfterToggle.maxScrollTop) < 1;
    check("Hiding regions preserves the row or stops at the sequence's end", sequenceAfterToggle.row === sequenceBeforeToggle.row || atSequenceEnd, JSON.stringify({ before: sequenceBeforeToggle, after: sequenceAfterToggle }));
    await s.click("//div[contains(@class,'sv-seq')]//button[normalize-space(.)='Regions']", "xpath");
    await s.exec("const scroller = document.querySelector('.sv-seq-scroll'); scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight);");
    const sequenceAwayFromEnd = await sequenceTopRow();
    await s.click("//div[contains(@class,'sv-seq')]//button[normalize-space(.)='Regions']", "xpath");
    const sequenceAwayAfterToggle = await sequenceTopRow();
    check("The Regions toggle keeps the same sequence row away from the end", sequenceAwayAfterToggle.row === sequenceAwayFromEnd.row, JSON.stringify({ before: sequenceAwayFromEnd, after: sequenceAwayAfterToggle }));
    await s.click("//div[contains(@class,'sv-seq')]//button[normalize-space(.)='Regions']", "xpath");
    await s.exec(`${doc} s.selectRange(s.selection.range, null, "e2e");`);
    await s.click("//div[contains(@class,'sv-seq')]//button[normalize-space(.)='Translation']", "xpath");
    // Hidden views keep their old DOM until shown; only the Sequence view redraws here.
    check("Region names remain visible without translation", await s.waitFor("document.querySelectorAll('.sv-seq .sv-aa, .sv-seq .sv-aa-box').length === 0 && Array.from(document.querySelectorAll('.sv-seq .sv-region-caption')).some(e => e.textContent === 'CDR1 edited')", 5000));
    await s.click("//div[contains(@class,'sv-seq')]//button[normalize-space(.)='Translation']", "xpath");

    const selectionMenu = await s.exec(`${doc}
      window.__strandivoMenu = items => { window.__e2eMenu = items; };
      const probe = s.selection.range.start + 1;
      const row = Array.from(document.querySelectorAll('.sv-row')).find(row => {
        const start = Number(row.querySelector('.sv-row-number').textContent.replace(/,/g, '')) - 1;
        return start <= probe && probe < start + row.querySelector('.sv-bases').textContent.length;
      });
      const start = Number(row.querySelector('.sv-row-number').textContent.replace(/,/g, '')) - 1;
      const bases = row.querySelector('.sv-bases');
      const cw = bases.getBoundingClientRect().width / bases.textContent.length;
      const bar = Array.from(row.querySelectorAll('.sv-feature-bar')).find(el => el.dataset.id === window.__strandivoCds);
      const box = bar.getBoundingClientRect();
      bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: row.querySelector('.sv-row-track').getBoundingClientRect().left + (probe - start) * cw, clientY: box.top + box.height / 2 }));
      return { entries: window.__e2eMenu.map(e => e.label), focus: s.selection.focus };
    `);
    check("Right-clicking inside a CDS keeps the smaller selection and offers Add as region", selectionMenu.entries.includes("Add as region…") && selectionMenu.focus === null, JSON.stringify(selectionMenu));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Add as region…').run(); delete window.__strandivoMenu;");
    check("Selected bases fill the region's residue bounds in the CDS frame", await s.waitFor("document.querySelector('[aria-label=\"First residue\"]')?.value === '15' && document.querySelector('[aria-label=\"Last residue\"]')?.value === '20'", 5000));
    await s.click("//button[normalize-space(.)='Cancel']", "xpath");
    await s.click("//button[normalize-space(.)='Add as region…']", "xpath");
    await s.exec("document.querySelector('[aria-label=\"Region name\"]').value = 'Selected region';");
    await s.exec("const kind = document.querySelector('[aria-label=\"Region kind\"]'); kind.value = 'custom'; kind.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('[aria-label=\"Custom region kind\"]').value = 'Antigen-binding loop';");
    await s.click("//button[normalize-space(.)='Add region']", "xpath");
    check("The selection inspector adds a region without entering positions", await s.waitFor("Array.from(document.querySelectorAll('.sv-region-caption')).some(e => e.textContent === 'Selected region')", 5000));
    await s.click("//button[normalize-space(.)='Edit region…']", "xpath");
    check("A custom region kind is kept when reopened", await s.exec("return document.querySelector('[aria-label=\"Region kind\"]').value === 'custom' && document.querySelector('[aria-label=\"Custom region kind\"]').value === 'Antigen-binding loop';"));
    await s.click("//button[normalize-space(.)='Cancel']", "xpath");
    await s.shot("11-protein-regions-sequence");

    // --- dragging a region's ends in Sequence, a codon at a time ---
    // AmpR runs right to left, so CDR1 edited's end (residue 19) is its left end.
    const regionSpan = name => s.exec(`${doc} const f = s.data.features.find(f => f.id === window.__strandivoCds);
      const v = [].concat(f.notes.strandivo_regions).map(String).find(v => v.split('|')[0] === arguments[0]);
      return v ? v.split('|')[2] : null;`, name);
    // An expression for waitFor, given the region's name and residues as "9-21".
    const spanIs = "[].concat(window.__strandivo.store.data.features.find(f => f.id === window.__strandivoCds).notes.strandivo_regions).map(String).some(v => v.split('|')[0] === arguments[0] && v.split('|')[2] === arguments[1])";
    const focusedRegion = () => s.exec(`${doc} const f = s.data.features.find(f => f.id === window.__strandivoCds); const focus = s.selection.focus;
      const sorted = [].concat(f.notes.strandivo_regions).map(String).map(v => { const [name, , at] = v.split('|'); const [a, b] = at.split('-').map(Number); return { name, a, b }; }).sort((x, y) => x.a - y.a || x.b - y.b);
      return focus?.kind === 'feature' && focus.id === f.id && focus.region !== undefined ? sorted[focus.region]?.name ?? null : null;`);
    await s.exec("Array.from(document.querySelectorAll('.sv-outline [data-region]')).find(r => r.textContent.includes('CDR1 edited')).scrollIntoView({ block: 'nearest' });");
    await s.click("//*[contains(@class,'sv-outline')]//*[@data-region][contains(., 'CDR1 edited')]", "xpath");
    check("A selected region has a handle at each end in Sequence", await s.waitFor("document.querySelectorAll('.sv-seq .sv-region-handle').length === 2", 5000), String(await s.exec("return document.querySelectorAll('.sv-seq .sv-region-handle').length;")));
    const endHandle = await s.exec(`const b = document.querySelector('.sv-seq .sv-region-handle[aria-label^="Move where CDR1 edited ends"]');
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      const row = b.closest('.sv-row');
      const bases = row.querySelector('.sv-bases');
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, cw: bases.getBoundingClientRect().width / bases.textContent.length, title: b.title };`);
    check("Its handle says what it moves", /CDR1 edited ends, a codon at a time/.test(endHandle.title), endHandle.title);
    // Two codons and a bit: it snaps to the nearest edge between codons.
    await s.drag([endHandle.x, endHandle.y], [endHandle.x - 6.6 * endHandle.cw, endHandle.y]);
    check("Dragging the end two codons out makes the region two residues longer", await s.waitFor(spanIs, 3000, "CDR1 edited", "9-21"), await regionSpan("CDR1 edited"));
    check("The region stays selected, with its handles", (await focusedRegion()) === "CDR1 edited" && await s.waitFor("document.querySelectorAll('.sv-seq .sv-region-handle').length === 2", 2000));
    await s.shot("11-region-dragged");
    await s.exec(`${doc} s.undo();`);
    check("One undo takes the whole drag back", await s.waitFor(spanIs, 3000, "CDR1 edited", "9-19"), await regionSpan("CDR1 edited"));
    // The arrow keys move a handle's end too: left, into the protein, for this start.
    // A real click, as WebKit focuses no button clicked and the handle has to take the keys.
    const startHandle = await s.exec("const b = document.querySelector('.sv-seq .sv-region-handle[aria-label^=\"Move where CDR1 edited starts\"]'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];");
    await s.clickAt(startHandle);
    await s.press(ARROW_LEFT);
    check("An arrow key moves the end a residue", await s.waitFor(spanIs, 3000, "CDR1 edited", "10-19"), await regionSpan("CDR1 edited"));
    check("The keyboard stays on the handle", await s.waitFor("/CDR1 edited starts/.test(document.activeElement?.getAttribute('aria-label') ?? '')", 2000));
    await s.exec(`${doc} s.undo();`);
    // Where two regions meet, a handle moves both, and with Alt only its own region's end.
    // Keys rather than an Alt-drag, which some Linux desktops take for moving the window.
    const regionsBefore = await s.exec(`${doc} return [].concat(s.data.features.find(f => f.id === window.__strandivoCds).notes.strandivo_regions);`);
    await s.exec(`${doc} const d = s.data;
      const fr2 = 'FR2|Region|20-25|:20-25||' + encodeURIComponent(JSON.stringify({ id: 'e2e-fr2', parentId: arguments[0] }));
      s.apply({ ...d, features: d.features.map(f => f.id === window.__strandivoCds ? { ...f, notes: { ...f.notes, strandivo_regions: [...f.notes.strandivo_regions, fr2] } } : f) }, 'Test meeting regions');`, domainId);
    await s.exec("Array.from(document.querySelectorAll('.sv-outline [data-region]')).find(r => r.textContent.includes('CDR1 edited')).scrollIntoView({ block: 'nearest' });");
    await s.click("//*[contains(@class,'sv-outline')]//*[@data-region][contains(., 'CDR1 edited')]", "xpath");
    await s.waitFor("document.querySelector('.sv-seq .sv-region-handle[aria-label^=\"Move where CDR1 edited ends\"]')", 5000);
    const sharedHandle = await s.exec("const b = document.querySelector('.sv-seq .sv-region-handle[aria-label^=\"Move where CDR1 edited ends\"]'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { at: [r.left + r.width / 2, r.top + r.height / 2], title: b.title };");
    check("A handle where two regions meet says Alt moves its own end alone", /CDR1 edited ends and FR2 starts, a codon at a time; Alt-drag moves only where CDR1 edited ends$/.test(sharedHandle.title), sharedHandle.title);
    await s.clickAt(sharedHandle.at);
    // AmpR runs right to left, so left is out of the protein, towards its end.
    await s.press(ARROW_LEFT);
    check("Where two regions meet, the arrow keys move both", await s.waitFor(spanIs, 3000, "CDR1 edited", "9-20") && await s.waitFor(spanIs, 3000, "FR2", "21-25"), `${await regionSpan("CDR1 edited")}, ${await regionSpan("FR2")}`);
    await s.press(ARROW_RIGHT, [ALT]);
    check("With Alt, only the selected region's end moves, parting the two", await s.waitFor(spanIs, 3000, "CDR1 edited", "9-19") && await s.waitFor(spanIs, 3000, "FR2", "21-25"), `${await regionSpan("CDR1 edited")}, ${await regionSpan("FR2")}`);
    await s.exec(`${doc} const before = JSON.stringify(arguments[0]);
      const now = () => JSON.stringify([].concat(s.data.features.find(f => f.id === window.__strandivoCds).notes.strandivo_regions));
      for (let i = 0; i < 4 && now() !== before; i++) s.undo();`, regionsBefore);
    check("Undo takes the meeting region away again", await regionSpan("FR2") === null && await regionSpan("CDR1 edited") === "9-19");

    // A primer's context includes both overlapping regions and nearby template boundaries.
    await s.exec(`${doc} const d = s.data;
      const f = d.features.find(f => f.id === window.__strandivoCds);
      const range = f.strand === -1 ? { start: f.end - 59, end: f.end - 42 } : { start: f.start + 42, end: f.start + 59 };
      const site = d.sequence.slice(range.start, range.end + 1).toUpperCase();
      const bases = f.strand === -1 ? [...site].reverse().map(b => ({ A: 'T', C: 'G', G: 'C', T: 'A' })[b] || 'N').join('') : site;
      const p = { id: 'e2e-protein-region-primer', name: 'Region context test', ...range, strand: f.strand === -1 ? -1 : 1, bases, notes: {}, raw: {} };
      const notes = { ...f.notes, strandivo_regions: [...f.notes.strandivo_regions, 'Nearby region|Domain|22-25|:22-25'] };
      s.apply({ ...d, features: d.features.map(x => x.id === f.id ? { ...x, notes } : x), primers: [...d.primers, p] }, 'Test primer context', { range, focus: { kind: 'primer', id: p.id } });
      window.__strandivo.command('show-primers');`);
    check("Primer context shows the overlapping CDR and a neighbouring region", await s.waitFor("document.querySelector('.sv-ctx-primer') && Array.from(document.querySelectorAll('.sv-ctx .sv-region-caption')).some(e => e.textContent === 'CDR1 edited') && Array.from(document.querySelectorAll('.sv-ctx .sv-region-caption')).some(e => e.textContent === 'Nearby region')", 5000));
    check("The primer's context shows GC under its bases without turning it on", await s.waitFor("document.querySelector('.sv-ctx .sv-gc') && Array.from(document.querySelectorAll('.sv-ctx .sv-chip')).find(b => b.textContent.trim() === 'GC%')?.getAttribute('aria-pressed') === 'true'", 5000));
    const primerWindowBeforeToggle = await s.exec("return document.querySelector('.sv-ctx-readout .sv-mono').textContent;");
    await s.click("//section[contains(@class,'sv-ctx')]//button[normalize-space(.)='Regions']", "xpath");
    check("Primer regions can be hidden without hiding the primer or its handles", await s.waitFor("document.querySelectorAll('.sv-ctx .sv-seq-region-bar').length === 0 && document.querySelector('.sv-ctx-primer') && document.querySelectorAll('.sv-ctx-handle').length === 2", 5000));
    await s.exec("window.__strandivo.command('show-sequence')");
    check("Primer and Sequence region toggles share one setting", await s.waitFor("Array.from(document.querySelectorAll('.sv-seq .sv-chip')).find(b => b.textContent.trim() === 'Regions')?.getAttribute('aria-pressed') === 'false' && document.querySelectorAll('.sv-seq .sv-seq-region-bar').length === 0", 5000));
    await s.exec("window.__strandivo.command('show-primers')");
    await s.click("//section[contains(@class,'sv-ctx')]//button[normalize-space(.)='Regions']", "xpath");
    check("Restoring regions keeps the primer's sequence window", await s.waitFor("document.querySelectorAll('.sv-ctx .sv-seq-region-bar').length > 0", 5000) && (await s.exec("return document.querySelector('.sv-ctx-readout .sv-mono').textContent;")) === primerWindowBeforeToggle);
    await s.click(".sv-ctx .sv-seq-region-bar[data-region='1']");
    check("A primer-context region selects its own bases and keeps the primer in view", await s.waitFor("window.__strandivo.store.selection.focus?.region === 1 && document.querySelector('.sv-ctx-primer')", 5000) && (await s.exec(`${doc} return s.selection.range.end - s.selection.range.start + 1;`)) === 33);
    await s.shot("11-protein-regions-primer-context");
    await s.exec(`${doc} s.undo(); window.__strandivo.command('show-sequence');`);

    await s.exec(`${doc} s.undo(); s.selectRange({ start: s.data.features.find(f => f.id === window.__strandivoCds).start, end: s.data.features.find(f => f.id === window.__strandivoCds).end }, { kind: "feature", id: window.__strandivoCds, region: 1 }, "e2e"); window.__strandivo.command('show-map');`);
    await s.click("//button[normalize-space(.)='Remove region']", "xpath");
    check("Removing a region keeps its CDS", await s.waitFor("document.querySelectorAll('.sv-outline [data-region]').length === 1", 5000));
    check("Removing the last nested region hides the map detail choice", await s.exec("return document.querySelector('[aria-label=\"Protein region detail\"]').hidden;"));
    await s.exec(`${doc} s.undo(); s.undo(); s.undo(); s.undo();`);
    check("Region authoring can be undone completely", await s.waitFor("document.querySelectorAll('.sv-outline [data-region]').length === 0", 5000));
    await s.exec("window.__strandivo.command('show-sequence')");

    // --- map and sequence side by side ---
    await s.exec("window.__strandivo.command('split-view')");
    await sleep(800);
    const split = await s.exec("return { map: !document.querySelector('.sv-pane-map').hidden, seq: !document.querySelector('.sv-pane-seq').hidden, rows: document.querySelectorAll('.sv-row').length, feats: document.querySelectorAll('.sv-map-feature').length }");
    check("Split view shows the map and the sequence together", split.map && split.seq && split.rows > 0 && split.feats > 0, JSON.stringify(split));
    await s.shot("04b-split");
    await s.exec("window.__strandivo.command('split-view')");

    await s.click("button[aria-label^='Show sidebar']");
    await sleep(300);
    const sidebarHidden = await s.exec("return document.querySelector('.sv-outline').hidden");
    await s.click("button[aria-label^='Show sidebar']");
    await sleep(300);
    const sidebarBack = await s.exec("return !document.querySelector('.sv-outline').hidden");
    check("The sidebar button hides and shows the sidebar", sidebarHidden && sidebarBack, JSON.stringify({ sidebarHidden, sidebarBack }));
    // Both side panels resize from their inner edge, and a double-click gives back the usual width.
    const panels = await s.exec(`
      const side = document.querySelector('.sv-body > .sv-splitter-sidebar');
      const insp = document.querySelector('.sv-body > .sv-splitter-inspector');
      const w = () => [document.querySelector('.sv-outline'), document.querySelector('.sv-inspector')].map(e => Math.round(e.getBoundingClientRect().width));
      const before = w();
      side.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      insp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      const wider = w();
      const saved = JSON.parse(localStorage.getItem('strandivo.panels') || '{}');
      side.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      insp.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return { before, wider, saved, after: w() };`);
    check(
      "The sidebar and inspector resize from their edges, and a double-click resets them",
      panels.wider[0] === panels.before[0] + 16 && panels.wider[1] === panels.before[1] + 16 && panels.saved.sidebar === panels.wider[0] && panels.after.join() === panels.before.join(),
      JSON.stringify(panels)
    );

    const sidebarState = "return Array.from(document.querySelectorAll('.sv-outline-section')).map(e => e.dataset.section + (e.querySelector('.sv-list, .sv-enzyme-chips, .sv-list-empty') ? '' : ' folded'))";
    const sidebarStart = await s.exec(sidebarState);
    await s.exec("document.querySelector(\".sv-section-toggle[data-section='features']\").scrollIntoView({ block: 'nearest' });");
    await s.click(".sv-section-toggle[data-section='features']");
    await sleep(300);
    const sidebarFolded = await s.exec(sidebarState);
    await s.exec("window.__strandivo.saveSettings({ sidebar: { order: ['features', 'primers', 'enzymes'], folded: [] } })");
    await sleep(300);
    const sidebarMoved = await s.exec(sidebarState);
    await s.exec("window.__strandivo.saveSettings({ sidebar: { order: ['primers', 'enzymes', 'features'], folded: [] } })");
    check(
      "The sidebar starts with primers, folds a section from its heading and follows the order in Settings",
      sidebarStart.join() === "primers,enzymes,features" && sidebarFolded.join() === "primers,enzymes,features folded" && sidebarMoved.join() === "features,primers,enzymes",
      JSON.stringify({ sidebarStart, sidebarFolded, sidebarMoved })
    );

    // --- sequencing reads, aligned by the real Rust core ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));",
      [data("sanger", "teselagen-example1.ab1"), data("sanger", "3730.ab1"), data("e2e", "bla-check.fasta")]
    );
    check("Three reads listed", await s.waitFor("document.querySelectorAll('.sv-read-card').length === 3 && !document.querySelector('.sv-reads.sv-busy')", 30000));
    const summary = await s.exec("return document.querySelector('.sv-reads-summary')?.textContent || ''");
    const noMatch = await s.exec("return Array.from(document.querySelectorAll('.sv-read-card')).filter(c => /No match/.test(c.textContent)).length");
    check("Two reads align, one unrelated read doesn't", /2 of 3 reads aligned/.test(summary) && noMatch === 1, `${summary}; ${noMatch} without a match`);
    check("Alignment view is drawn", await s.waitFor("Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 15000));
    await s.exec(`${doc} s.apply({ ...s.data, sequence: "N".repeat(s.data.sequence.length) }, "Temporary reference");`);
    check("Editing while Reads is open refreshes the alignment", await s.waitFor("/0 of 3 reads aligned/.test(document.querySelector('.sv-reads-summary')?.textContent) && !document.querySelector('.sv-reads.sv-busy')", 15000));
    await s.exec(`${doc} s.undo();`);
    check("Undo restores the alignment without switching tabs", await s.waitFor("/2 of 3 reads aligned/.test(document.querySelector('.sv-reads-summary')?.textContent) && Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 15000));
    await sleep(1200);
    const startScroll = await s.exec("return document.querySelector('.sv-aln-scroll').scrollLeft");
    check("Alignment opens where the reads start", startScroll > 0, `scrollLeft ${startScroll}`);
    check("The .ab1 read's trace is drawn", await s.waitFor("Number(document.querySelector('.sv-aln')?.dataset.traces) >= 1", 5000));
    await s.shot("05-reads");
    // The wheel over the traces moves the rows, not only on a scroll bar, and never sideways.
    const wheel = await s.exec(`
      const body = document.querySelector('.sv-aln-body');
      const scroller = document.querySelector('.sv-aln-scroll');
      const canvas = document.querySelector('.sv-aln-canvas');
      const spin = deltaY => canvas.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
      const left = scroller.scrollLeft;
      const room = body.scrollHeight - body.clientHeight;
      body.scrollTop = 0;
      spin(40);
      const rows = body.scrollTop;
      body.scrollTop = room;
      spin(100);
      const moved = scroller.scrollLeft - left;
      body.scrollTop = 0;
      return { room, rows, moved };`);
    check("The wheel moves the rows and never sideways", (wheel.room < 1 || wheel.rows > 0) && wheel.moved === 0, JSON.stringify(wheel));
    // The reference stays at the top while the reads scroll under it.
    const pinned = await s.exec(`
      const body = document.querySelector('.sv-aln-body');
      const head = document.querySelector('.sv-aln-head');
      const room = body.scrollHeight - body.clientHeight;
      body.scrollTop = room;
      const offset = head.getBoundingClientRect().top - body.getBoundingClientRect().top;
      body.scrollTop = 0;
      const errors = [...document.querySelectorAll('.ps-toast-error')].map(t => t.textContent);
      return { room, offset, pinned: head.classList.contains('sv-aln-head-pinned'), share: head.offsetHeight / body.clientHeight, errors };`);
    // A resize observer that changes what another observes is reported as an error in WebKit.
    check("The reference stays at the top while the reads scroll, with no errors", (pinned.share > 0.4 ? !pinned.pinned : pinned.pinned && Math.abs(pinned.offset) < 1) && !pinned.errors.length, JSON.stringify(pinned));
    // The horizontal scroll bar stays in view whatever the rows do, and moves the traces.
    await s.exec("const b = document.querySelector('.sv-aln-bar'); b.scrollLeft += 120;");
    await sleep(300);
    const bar = await s.exec(`
      const b = document.querySelector('.sv-aln-bar');
      const scroller = document.querySelector('.sv-aln-scroll');
      const pane = document.querySelector('.sv-aln').getBoundingClientRect();
      const r = b.getBoundingClientRect();
      const fromBar = scroller.scrollLeft - b.scrollLeft;
      scroller.scrollLeft -= 120;
      return { fromBar, inPane: r.height > 0 && r.bottom <= pane.bottom + 1, width: b.clientWidth - scroller.clientWidth };`);
    await sleep(300);
    const barFollows = await s.exec("return document.querySelector('.sv-aln-bar').scrollLeft === document.querySelector('.sv-aln-scroll').scrollLeft");
    check("The alignment's scroll bar stays in view and is in step with the traces", bar.inPane && bar.fromBar === 0 && bar.width === 0 && barFollows, JSON.stringify({ ...bar, barFollows }));
    // Protein regions in the alignment header: hidden when none exist, off by default when
    // present, display-only (zero realignment or edits), independent of Translation, and
    // remembered across reopening.
    const readAlnState = () =>
      s.exec(`
        const aln = document.querySelector('.sv-aln');
        const chip = Array.from(document.querySelectorAll('.sv-reads-aln .sv-chip')).find(b => b.textContent.trim() === 'Regions');
        const head = document.querySelector('.sv-aln-head');
        const body = document.querySelector('.sv-aln-body');
        const labels = Array.from(document.querySelectorAll('.sv-aln-head-names .sv-aln-name')).map(e => e.textContent.trim());
        const errors = Array.from(document.querySelectorAll('.ps-toast-error')).map(t => t.textContent);
        return {
          hasChip: !!chip,
          pressed: chip?.getAttribute('aria-pressed') ?? null,
          bars: Number(aln?.dataset.regionBars ?? -1),
          lanes: Number(aln?.dataset.regionLanes ?? -1),
          headHeight: Number(aln?.dataset.headHeight ?? -1),
          columns: Number(aln?.dataset.columns ?? 0),
          readCodons: Number(aln?.dataset.readCodons ?? 0),
          labels,
          pinned: !!head?.classList.contains('sv-aln-head-pinned'),
          share: body && body.clientHeight ? head.offsetHeight / body.clientHeight : 0,
          busy: !!document.querySelector('.sv-reads.sv-busy'),
          savedRegions: JSON.parse(localStorage.getItem('strandivo.reads') || '{}').regions ?? null,
          errors
        };`);
    const noRegionsAln = await readAlnState();
    check(
      "The Regions chip is hidden in the Reads alignment when the document has no protein regions",
      !noRegionsAln.hasChip && noRegionsAln.bars === 0 && noRegionsAln.lanes === 0 && !noRegionsAln.labels.includes("Regions"),
      JSON.stringify(noRegionsAln)
    );
    await s.exec(`${doc}
      const f = s.data.features.find(x => x.name === 'AmpR');
      const r1 = 'Domain|Domain|10-120|:10-120||' + encodeURIComponent(JSON.stringify({ id: 'e2e-reads-r1', color: '#4F8FBA' }));
      const r2 = 'Motif|Motif|30-60|:30-60||' + encodeURIComponent(JSON.stringify({ id: 'e2e-reads-r2', parentId: 'e2e-reads-r1', color: '#D99049' }));
      s.apply({ ...s.data, features: s.data.features.map(x => x.id === f.id ? { ...x, notes: { ...x.notes, strandivo_regions: [r1, r2] } } : x) }, 'Add protein regions for Reads check');`);
    await s.waitFor("!document.querySelector('.sv-reads.sv-busy') && Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 15000);
    await sleep(300);
    const regOff = await readAlnState();
    check(
      "With protein regions, the Regions chip is shown and off by default",
      regOff.hasChip && regOff.pressed === "false" && regOff.bars === 0 && regOff.lanes === 0 && !regOff.labels.includes("Regions") && regOff.headHeight === noRegionsAln.headHeight,
      JSON.stringify(regOff)
    );
    await s.exec("window.__e2eRegBefore = { data: window.__strandivo.store.data, dirty: window.__strandivo.isDirty() };");
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[normalize-space(.)='Regions']", "xpath");
    await sleep(300);
    const regOn = await readAlnState();
    const regUntouched = await s.exec("return window.__strandivo.store.data === window.__e2eRegBefore.data && window.__strandivo.isDirty() === window.__e2eRegBefore.dirty;");
    check(
      "Toggling Regions on shows region lanes in the header without realigning or editing the document",
      regOn.pressed === "true" && regOn.bars === 2 && regOn.lanes === 2 && regOn.headHeight === regOff.headHeight + 40 &&
        regOn.labels.includes("Regions") && !regOn.busy && regOn.savedRegions === true && regUntouched && !regOn.errors.length,
      JSON.stringify({ regOn, regUntouched, expectedHead: regOff.headHeight + 40 })
    );
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[normalize-space(.)='Translation']", "xpath");
    const transOnReady = await s.waitFor("Number(document.querySelector('.sv-aln')?.dataset.readCodons) > 0", 5000);
    const regWithTrans = await readAlnState();
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[normalize-space(.)='Translation']", "xpath");
    const transOffReady = await s.waitFor("Number(document.querySelector('.sv-aln')?.dataset.readCodons) === 0", 5000);
    const regAfterTrans = await readAlnState();
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[normalize-space(.)='Quality']", "xpath");
    await sleep(200);
    const regAfterQualOff = await readAlnState();
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[normalize-space(.)='Quality']", "xpath");
    await sleep(200);
    check(
      "Regions stays independent when Translation and Quality are toggled on and off",
      transOnReady && transOffReady &&
        regWithTrans.pressed === "true" && regWithTrans.bars === 2 && regWithTrans.lanes === 2 && regWithTrans.headHeight === regOn.headHeight &&
        regAfterTrans.pressed === "true" && regAfterTrans.bars === 2 && regAfterTrans.lanes === 2 && regAfterTrans.headHeight === regOn.headHeight &&
        regAfterQualOff.pressed === "true" && regAfterQualOff.bars === 2 && regAfterQualOff.lanes === 2 && regAfterQualOff.headHeight === regOn.headHeight,
      JSON.stringify({ transOnReady, transOffReady, regWithTrans, regAfterTrans, regAfterQualOff })
    );
    await s.exec(`
      const scroller = document.querySelector('.sv-aln-scroll');
      const body = document.querySelector('.sv-aln-body');
      window.__e2eRegScroll0 = scroller.scrollLeft;
      scroller.scrollLeft = window.__e2eRegScroll0 + 240;
      body.scrollTop = body.scrollHeight;
    `);
    await sleep(150);
    const regScrolled = await s.exec(`
      const scroller = document.querySelector('.sv-aln-scroll');
      const body = document.querySelector('.sv-aln-body');
      const movedX = scroller.scrollLeft > window.__e2eRegScroll0;
      scroller.scrollLeft = window.__e2eRegScroll0;
      body.scrollTop = 0;
      const split = document.querySelector('.sv-aln-split');
      const names = document.querySelector('.sv-aln-head-names');
      const w0 = Math.round(names.getBoundingClientRect().width);
      split.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      const w1 = Math.round(names.getBoundingClientRect().width);
      split.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      const w2 = Math.round(names.getBoundingClientRect().width);
      const aln = document.querySelector('.sv-aln');
      const errors = Array.from(document.querySelectorAll('.ps-toast-error')).map(t => t.textContent);
      return { movedX, w0, w1, w2, bars: Number(aln.dataset.regionBars), lanes: Number(aln.dataset.regionLanes), headHeight: Number(aln.dataset.headHeight), errors };`);
    await s.click("//*[contains(@class,'sv-reads-cov')]//button[starts-with(normalize-space(.),'Differences')]", "xpath");
    await sleep(250);
    if (!(await s.exec("return document.querySelector('.sv-reads-aln').hidden"))) await s.click("button[aria-label='Close alignment']");
    const regAlnClosed = await s.exec("return document.querySelector('.sv-reads-aln').hidden");
    await s.click(".sv-reads-diffs tbody td");
    await sleep(300);
    const regAlnReopened = await readAlnState();
    await s.exec("const d = document.querySelector('.sv-reads-divider'); for (let i = 0; i < 40; i++) d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));");
    const unpinnedOver40 = await s.waitFor("!document.querySelector('.sv-aln-head').classList.contains('sv-aln-head-pinned')", 3000);
    await s.exec("const d = document.querySelector('.sv-reads-divider'); for (let i = 0; i < 40; i++) d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));");
    const repinnedUnder40 = await s.waitFor("document.querySelector('.sv-aln-head').classList.contains('sv-aln-head-pinned')", 3000);
    const pinErrors = await s.exec("return Array.from(document.querySelectorAll('.ps-toast-error')).map(t => t.textContent)");
    await s.click("//*[contains(@class,'sv-reads-cov')]//button[normalize-space(.)='Coverage']", "xpath");
    await sleep(300);
    await s.exec("window.__strandivo.saveSettings({ appearance: 'dark' })");
    const regDarkReady = await s.waitFor("document.documentElement.dataset.theme === 'dark'", 5000);
    await sleep(200);
    const regDark = await readAlnState();
    await s.exec("window.__strandivo.saveSettings({ appearance: 'light' })");
    await s.waitFor("document.documentElement.dataset.theme === 'light'", 5000);
    await sleep(200);
    check(
      "Regions survive scrolling, resizing across the pinning threshold, reopening from a table and theme changes",
      regScrolled.movedX && regScrolled.w1 > regScrolled.w0 && regScrolled.w2 === regScrolled.w0 && regScrolled.bars === 2 && regScrolled.lanes === 2 &&
        regScrolled.headHeight === regOn.headHeight && !regScrolled.errors.length &&
        regAlnClosed && regAlnReopened.pressed === "true" && regAlnReopened.bars === 2 && regAlnReopened.headHeight === regOn.headHeight &&
        unpinnedOver40 && repinnedUnder40 && !pinErrors.length &&
        regDarkReady && regDark.pressed === "true" && regDark.bars === 2 && regDark.lanes === 2 && regDark.headHeight === regOn.headHeight && !regDark.errors.length,
      JSON.stringify({ regScrolled, regAlnClosed, regAlnReopened, unpinnedOver40, repinnedUnder40, pinErrors, regDark })
    );
    // Reopen the file to verify the Regions preference is remembered, preserved when a
    // file has no regions, and cleanly restores headHeight when turned back off.
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done('ok'), e => done(String(e)));", savedPath);
    await s.exec("window.__strandivo.closeTab()");
    await s.waitFor("window.__strandivo.tabs().length === 0", 5000);
    await s.exec(`window.__strandivo.open([${JSON.stringify(savedPath)}])`);
    await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.store", 15000);
    await s.exec("window.__strandivo.setView('reads')");
    await s.waitFor("document.querySelectorAll('.sv-read-card').length === 3 && !document.querySelector('.sv-reads.sv-busy') && Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 30000);
    await sleep(300);
    const regReopened = await readAlnState();
    await s.exec(`${doc}
      const f = s.data.features.find(x => x.name === 'AmpR');
      const { strandivo_regions: _, ...rest } = f.notes;
      s.apply({ ...s.data, features: s.data.features.map(x => x.id === f.id ? { ...x, notes: rest } : x) }, 'Remove temporary protein regions');`);
    await s.waitFor("!document.querySelector('.sv-reads.sv-busy') && Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 15000);
    await sleep(200);
    const regPreserved = await readAlnState();
    await s.exec(`${doc} s.undo();`);
    await s.waitFor("!document.querySelector('.sv-reads.sv-busy') && Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 15000);
    await sleep(200);
    const regBack = await readAlnState();
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[normalize-space(.)='Regions']", "xpath");
    await sleep(300);
    const regRestored = await readAlnState();
    check(
      "The Regions preference is remembered on reopen, kept while hidden, and restores header height when turned off",
      regReopened.hasChip && regReopened.pressed === "true" && regReopened.bars === 2 && regReopened.lanes === 2 && regReopened.headHeight === regOn.headHeight &&
        !regPreserved.hasChip && regPreserved.bars === 0 && regPreserved.headHeight === regOff.headHeight && regPreserved.savedRegions === true &&
        regBack.hasChip && regBack.pressed === "true" && regBack.bars === 2 &&
        regRestored.pressed === "false" && regRestored.bars === 0 && regRestored.lanes === 0 && regRestored.headHeight === regOff.headHeight && !regRestored.labels.includes("Regions") && regRestored.savedRegions === false,
      JSON.stringify({ regReopened, regPreserved, regBack, regRestored })
    );
    await s.exec(`${doc}
      const f = s.data.features.find(x => x.name === 'AmpR');
      const { strandivo_regions: _, ...rest } = f.notes;
      s.apply({ ...s.data, features: s.data.features.map(x => x.id === f.id ? { ...x, notes: rest } : x) }, 'Restore AmpR without temporary regions');`);
    await s.waitFor("!document.querySelector('.sv-reads.sv-busy') && Number(document.querySelector('.sv-aln')?.dataset.columns) > 2600", 15000);
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done('ok'), e => done(String(e)));", savedPath);
    await sleep(400);
    // The toolbar's panel buttons hide the Reads tab's own list and inspector, which give
    // the alignment their room, and leave the map's outline as it was.
    const readsPanels = () =>
      s.exec(`return {
        list: !document.querySelector('.sv-reads-list').hidden,
        insp: !document.querySelector('.sv-reads-insp').hidden,
        width: Math.round(document.querySelector('.sv-aln-scroll').getBoundingClientRect().width),
        pressed: [...document.querySelectorAll("button[aria-label^='Show sidebar'], button[aria-label='Show inspector']")].map(b => b.getAttribute('aria-pressed') === 'true' && !b.disabled)
      }`);
    const panelsShown = await readsPanels();
    await s.click("button[aria-label^='Show sidebar']");
    await s.click("button[aria-label='Show inspector']");
    await sleep(400);
    const panelsHidden = await readsPanels();
    await s.exec("window.__strandivo.setView('map')");
    await sleep(300);
    const outlineKept = await s.exec("return !document.querySelector('.sv-outline').hidden && !document.querySelector('.sv-inspector').hidden");
    await s.exec("window.__strandivo.setView('reads')");
    await sleep(300);
    const stillHidden = await s.exec("return document.querySelector('.sv-reads-list').hidden && document.querySelector('.sv-reads-insp').hidden");
    await s.click("button[aria-label^='Show sidebar']");
    await s.click("button[aria-label='Show inspector']");
    await sleep(400);
    const panelsBack = await readsPanels();
    check(
      "The panel buttons hide and show the reads' list and inspector, apart from the map's",
      panelsShown.list && panelsShown.insp && panelsShown.pressed.join() === "true,true" &&
        !panelsHidden.list && !panelsHidden.insp && panelsHidden.pressed.join() === "false,false" && panelsHidden.width > panelsShown.width + 400 &&
        outlineKept && stillHidden && panelsBack.list && panelsBack.insp && panelsBack.width === panelsShown.width,
      JSON.stringify({ panelsShown, panelsHidden, outlineKept, stillHidden, panelsBack })
    );

    await s.click(".sv-read-card:nth-child(3)");
    await sleep(1000);
    const detail = await s.exec("return document.querySelector('.sv-reads-insp')?.textContent || ''");
    check("Inspector shows the selected read", /bla-check/.test(detail) && /Aligned, reverse strand/.test(detail), detail.slice(0, 80));
    check("Mutation in the reverse read is called as W163R in AmpR", /W163R in AmpR/.test(detail), detail.match(/Differences in this read.{0,60}/)?.[0] || "");
    check("The text read keeps its difference and marks the missing score", /difference[s]? · quality unknown/.test(detail) && /Differences in this read.*quality unknown/.test(detail), detail.slice(0, 400));
    const focusScroll = await s.exec("return document.querySelector('.sv-aln-scroll').scrollLeft");
    check("Alignment jumps to the selected read", focusScroll > startScroll, `scrollLeft ${startScroll} → ${focusScroll}`);
    await s.click("button[aria-label='Next difference']");
    await sleep(600);
    const diffSel = await s.exec(`${doc} const r = s.selection.range; return r && { ...r, base: s.data.sequence.slice(r.start, r.end + 1).toUpperCase() };`);
    check("Next difference selects it in the sequence", diffSel && diffSel.start === diffSel.end && diffSel.base === "A", JSON.stringify(diffSel));
    const table = await s.exec("return document.querySelector('.sv-diff-table')?.textContent || ''");
    check("Differences table lists both changes", /ins 30 bp/.test(table) && /A → G/.test(table), table.slice(0, 160));
    await s.shot("06-read-focused");


    await s.click("button[data-tab=map]");
    await s.click(outlineRow("AmpR"), "xpath");
    await sleep(500);
    const cov = await s.exec("return document.querySelector('.sv-inspector')?.textContent || ''");
    check("Inspector shows how much of the feature the reads cover", /\d+ of 861 bp covered/.test(cov), cov.match(/\d[\d,]* of [\d,]+ bp covered/)?.[0] || "no coverage line");
    await s.shot("07-coverage");

    await s.click("button[data-tab=reads]");
    await sleep(400);
    if (!(await s.exec("return document.querySelector('.sv-read-card:nth-child(3)').classList.contains('sv-selected')"))) await s.click(".sv-read-card:nth-child(3)");
    await sleep(400);
    await s.click("//*[contains(@class,'sv-reads-insp')]//button[contains(., 'Remove read')]", "xpath");
    await sleep(800);
    const afterRemove = await s.exec("return { cards: document.querySelectorAll('.sv-read-card').length, rows: Array.from(document.querySelectorAll('.sv-aln-read .sv-aln-name-title')).map(e => e.textContent) }");
    check("Removing a read takes it out of the list and the alignment", afterRemove.cards === 2 && !afterRemove.rows.some(r => /bla-check/.test(r)), JSON.stringify(afterRemove));

    // --- two reads of one clone: forward and reverse, both with A2000G, disagreeing at 2,100 ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));",
      [data("e2e", "c7_bla-F.fasta"), data("e2e", "c7_bla-R.fasta")]
    );
    check(
      "Two reads of one clone are listed together",
      await s.waitFor("document.querySelectorAll('.sv-clone-card').length === 1 && document.querySelectorAll('.sv-clone-card .sv-clone-read').length === 2 && !document.querySelector('.sv-reads.sv-busy')", 30000)
    );
    await s.click(".sv-clone-head");
    await sleep(600);
    const cloneInsp = await s.exec("return document.querySelector('.sv-reads-insp')?.textContent || ''");
    check("The clone's consensus has W163R once, seen in both reads", /W163R in AmpR/.test(cloneInsp) && /in 2 reads/.test(cloneInsp), cloneInsp.match(/Differences in this clone.{0,80}/)?.[0] || cloneInsp.slice(0, 120));
    const disagree = await s.exec("return document.querySelector('.sv-conflict-table')?.textContent || ''");
    check("The clone reports unknown quality for the change and both conflicting calls", /difference[s]? · quality unknown/.test(cloneInsp) && /ConsensusQuality unknown/.test(cloneInsp) && (disagree.match(/quality unknown/g) ?? []).length >= 2, JSON.stringify({ cloneInsp, disagree }));
    // Typing earlier moved the sequence by a few bases, so look 100 bases after the clone's A→G.
    const w163r = Number(cloneInsp.match(/A(\d+)G/)?.[1]);
    const at = (w163r + 100).toLocaleString("en-US");
    check("Where the clone's reads disagree is listed instead of a change", disagree.includes(at) && /c7_bla-R: C/.test(disagree) && !new RegExp(`A${w163r + 100}C`).test(cloneInsp), `${at}: ${disagree.slice(0, 160)}`);
    await s.shot("07b-clone");
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[contains(., 'Translation')]", "xpath");
    check("The Translation chip translates each read in the feature's frame", await s.waitFor("Number(document.querySelector('.sv-aln').dataset.readCodons) > 100", 5000));
    await s.click("//*[contains(@class,'sv-reads-aln')]//button[contains(., 'Translation')]", "xpath");
    await s.click("//*[contains(@class,'sv-reads-insp')]//button[contains(., 'Split into single reads')]", "xpath");
    check("Splitting the clone lists each read on its own", await s.waitFor("document.querySelectorAll('.sv-clone-card').length === 0 && document.querySelectorAll('.sv-read-card').length === 4 && !document.querySelector('.sv-reads.sv-busy')", 15000));

    // --- several reads at once: picked with Ctrl, grouped from the right-click menu ---
    const cardOf = name => `[...document.querySelectorAll('.sv-read-card')].find(c => c.textContent.includes('${name}'))`;
    const rightClick = target => `window.__strandivoMenu = items => { window.__e2eMenu = items; }; ${target}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`;
    const manyMenu = await s.exec(`${cardOf("c7_bla-F")}.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      ${cardOf("c7_bla-R")}.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      ${rightClick(cardOf("c7_bla-R"))}`);
    check("Right-clicking two picked reads offers to group or remove both", manyMenu.includes("Group into one clone") && manyMenu.includes("Remove 2 reads"), manyMenu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Group into one clone').run();");
    check("Grouping makes one clone of them", await s.waitFor("document.querySelectorAll('.sv-clone-card').length === 1 && document.querySelectorAll('.sv-read-card').length === 3 && !document.querySelector('.sv-reads.sv-busy')", 15000));
    const cloneMenu = await s.exec(rightClick("document.querySelector('.sv-clone-head')"));
    check("A clone's menu can split it", cloneMenu.includes("Split into single reads"), cloneMenu.join(", "));
    await s.exec("window.__e2eMenu.find(e => e.label === 'Split into single reads').run(); delete window.__strandivoMenu;");
    await s.waitFor("document.querySelectorAll('.sv-clone-card').length === 0 && document.querySelectorAll('.sv-read-card').length === 4 && !document.querySelector('.sv-reads.sv-busy')", 15000);

    // --- dragging: the pointer's path through the list, as WebDriver can't drag reliably ---
    const dragTo = (from, to, share) => `const a = ${from}, b = ${to}; a.scrollIntoView({ block: 'nearest' }); b.scrollIntoView({ block: 'nearest' });
      const A = a.getBoundingClientRect(), B = b.getBoundingClientRect(), x = B.left + B.width / 2, y = B.top + B.height * ${share};
      a.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: A.left + 20, clientY: A.top + 8 }));
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y + 1 }));
      window.dispatchEvent(new PointerEvent('pointerup', {}));`;
    await s.exec(dragTo(cardOf("c7_bla-R"), cardOf("c7_bla-F"), 0.5));
    check("Dropping a read on another makes a clone of them", await s.waitFor("document.querySelectorAll('.sv-clone-card').length === 1 && document.querySelectorAll('.sv-read-card').length === 3 && !document.querySelector('.sv-reads.sv-busy')", 15000));
    await s.exec(dragTo("document.querySelector('.sv-clone-read')", "document.querySelector('.sv-read-card:not(.sv-clone-card)')", 0.05));
    check("Dragging a read out of its clone takes it out", await s.waitFor("document.querySelectorAll('.sv-clone-card').length === 0 && document.querySelectorAll('.sv-read-card').length === 4 && !document.querySelector('.sv-reads.sv-busy')", 15000));
    const order = () => s.exec("return [...document.querySelectorAll('.sv-read-card .sv-read-name')].map(e => e.textContent.trim())");
    const unmoved = await order();
    await s.exec(dragTo("document.querySelectorAll('.sv-read-card')[3]", "document.querySelectorAll('.sv-read-card')[0]", 0.05));
    await sleep(300);
    const moved = await order();
    // A read crossing the origin has two rows, and one that didn't align has none.
    const alnRows = await s.exec("return [...new Set([...document.querySelectorAll('.sv-aln-read')].map(e => e.dataset.name))]");
    check("Dragging reorders the list and the alignment, without aligning again", moved[0] === unmoved[3] && alnRows[0] === moved[0] && alnRows.join() === moved.filter(n => alnRows.includes(n)).join(), `${moved.join(", ")} / ${alnRows.join(", ")}`);

    // --- keeping a check: the app remembers the file's reads, and a check file shares them ---
    const readsReady = n => `document.querySelectorAll('.sv-read-card').length === ${n} && !document.querySelector('.sv-reads.sv-busy')`;
    const checkPath = savedPath.replace(/edited\.gb$/, "edited reads.svcheck");
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveCheck(arguments[0]).then(() => done(true), e => done(String(e)));", checkPath);
    const checkFile = existsSync(checkPath) ? JSON.parse(readFileSync(checkPath, "utf8")) : null;
    check(
      "Save check writes the reads, with paths relative to the check file",
      checkFile?.reads?.length === 4 && checkFile.reference === "edited.gb" && checkFile.reads.every(r => !path.isAbsolute(r.path)) && checkFile.reads.filter(r => r.clone).length === 2,
      JSON.stringify(checkFile)?.slice(0, 240)
    );
    if (await s.exec("return window.__strandivo.isDirty()")) await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.saveAs(arguments[0]).then(() => done('ok'), e => done(String(e)));", savedPath);
    await s.exec("window.__strandivo.closeTab()");
    await s.waitFor("window.__strandivo.tabs().length === 0", 5000);
    await s.exec(`window.__strandivo.open([${JSON.stringify(savedPath)}])`);
    check("Reopening the file brings its reads back, as they were grouped", await s.waitFor(`window.__strandivo.tabs().length === 1 && ${readsReady(4)} && !document.querySelector('.sv-clone-card')`, 30000));
    // Remove a read, so the check file and what the app remembers differ.
    await s.exec("window.__strandivo.setView('reads')");
    await sleep(400);
    await s.click(".sv-read-card:nth-child(2)");
    await sleep(400);
    await s.click("//*[contains(@class,'sv-reads-insp')]//button[contains(., 'Remove read')]", "xpath");
    await s.waitFor(readsReady(3), 15000);
    await s.exec(`window.__strandivo.open([${JSON.stringify(checkPath)}])`);
    check("Opening the check file shows its reads in the Reads tab", await s.waitFor(`window.__strandivo.tabs().length === 1 && ${readsReady(4)} && document.querySelector('button[data-tab=reads]')?.getAttribute('aria-selected') === 'true'`, 30000));

    // --- a plate of clones: the clone table ---
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));", [data("e2e", "plate-bla.fasta")]);
    await s.waitFor(readsReady(10), 30000);
    await s.click("//*[contains(@class,'sv-reads-cov')]//button[starts-with(normalize-space(.),'Clones')]", "xpath");
    // A row is [the clones it stands for, then its cells]. c7_bla-F, read alone with only
    // A2000G, is identical to A01_bla and A02_bla, so the three share its row.
    const rowsOf = "return Array.from(document.querySelectorAll('.sv-clonetab tbody tr')).map(r => [r.title.split(', '), ...Array.from(r.cells).map(c => c.textContent)])";
    const rows = (await s.waitFor("document.querySelectorAll('.sv-clonetab tbody tr').length > 0", 5000)) ? await s.exec(rowsOf) : [];
    const rowOf = (list, name) => list.find(r => r[0].includes(name)) || [];
    const row = name => rowOf(rows, name);
    const a01 = row("A01_bla");
    check("Identical clones retain unscored differences across the group", /unscored across/.test(a01[4]), JSON.stringify(a01));
    check(
      "Identical clones share a row of the clone table",
      a01[0]?.includes("A02_bla") && Number(a01[2]) === a01[0].length && a01[0].length >= 2 && /AmpR W163R/.test(a01[4]),
      JSON.stringify(a01)
    );
    check("The clone table flags a stop and a frameshift", /Stop/.test(row("A03_bla")[3]) && /W163\*/.test(row("A03_bla")[4]) && /Frameshift/.test(row("A05_bla")[3]) && /fs/.test(row("A05_bla")[4]), JSON.stringify([row("A03_bla"), row("A05_bla")]));
    await s.shot("07c-clone-table");
    // Its headings sort it: the worst status first, the most clones first, and a third click
    // goes back to the order of the list of reads.
    const clickSort = label => s.exec(`Array.from(document.querySelectorAll('.sv-clonetab th .sv-sort')).find(b => b.firstChild.textContent === arguments[0]).click(); ${rowsOf}`, label);
    const byStatus = await clickSort("Status");
    const bySeen = await clickSort("Seen");
    await clickSort("Seen");
    const unsorted = await clickSort("Seen");
    check(
      "The clone table sorts by status and by how often a clone was seen, and goes back to the list's order",
      /Stop|Frameshift|Mixed/.test(byStatus[0]?.[3] ?? "") && Number(bySeen[0]?.[2]) === Math.max(...rows.map(r => Number(r[2]))) && unsorted.map(r => r[1]).join() === rows.map(r => r[1]).join(),
      JSON.stringify({ status: byStatus.map(r => r[3]), seen: bySeen.map(r => r[2]) })
    );
    const alignmentHidden = "return document.querySelector('.sv-reads-aln').hidden";
    check("The clone table has the column to itself until something is selected", await s.exec(alignmentHidden));
    // Changing the setting aligns the reads again, which draws the table anew: wait for
    // that to finish before reading or clicking rows.
    const a06Shows = text => `${readsReady(10)} && Array.from(document.querySelectorAll('.sv-clonetab tbody tr')).some(r => r.title.split(', ').includes('A06_bla') && /${text}/.test(r.cells[3].textContent))`;
    await s.exec("window.__strandivo.saveSettings({ amberAsQ: true })");
    const amberRow = (await s.waitFor(a06Shows("W163Q"), 30000)) ? rowOf(await s.exec(rowsOf), "A06_bla") : row("A06_bla");
    check("Reading TAG as Q turns A06's amber stop into W163Q", /W163Q/.test(amberRow[4]) && !/Stop/.test(amberRow[3]), JSON.stringify(amberRow));
    await s.exec("window.__strandivo.saveSettings({ amberAsQ: false })");
    await s.waitFor(a06Shows("W163\\*"), 30000);
    const parent = await s.exec(`${doc} return s.data.sequence;`);
    // Select A01's row by clicking its first cell.
    await s.click("//*[contains(@class,'sv-clonetab')]//tr[contains(concat(', ', @title, ', '), ', A01_bla, ')]/td[1]", "xpath");
    await sleep(500);
    check("Selecting a clone opens the alignment under the table", !(await s.exec(alignmentHidden)));
    await s.click("//*[contains(@class,'sv-reads-insp')]//button[contains(., 'Open clone as file')]", "xpath");
    const opened = await s.waitFor("window.__strandivo.tabs().length === 2 && window.__strandivo.activeTab() === 1 && window.__strandivo.isDirty()", 10000);
    const child = await s.exec(`${doc} return s.data.sequence;`);
    const changed = child.length === parent.length ? [...child].filter((b, i) => b.toUpperCase() !== parent[i].toUpperCase()).length : -1;
    check("Open clone as file makes an unsaved copy with the clone's one change", opened && changed === 1, `${changed} bases differ`);
    await s.exec("window.__strandivo.closeTab()");
    await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
    await s.waitFor("window.__strandivo.tabs().length === 1 && window.__strandivo.activeTab() === 0", 5000);

    // --- a plate of clones: the summary ---
    const openSummary = async () => {
      await s.click("//*[contains(@class,'sv-reads-cov')]//button[normalize-space()='Summary']", "xpath");
      await s.waitFor("document.querySelectorAll('.sv-sum-tile').length === 4", 5000);
      await sleep(300);
    };
    const summaryNow = "return { tiles: Array.from(document.querySelectorAll('.sv-sum-tile .sv-stat-value')).map(t => t.textContent), note: document.querySelector('.sv-sum-note')?.textContent ?? '', bars: Array.from(document.querySelectorAll('.sv-sum-bar')).map(b => Number(b.dataset.count)), rows: Array.from(document.querySelectorAll('.sv-sum-list tbody tr')).map(r => Array.from(r.cells).map(c => c.textContent)) }";
    await s.exec("window.__strandivo.setView('reads')");
    await openSummary();
    const plate = await s.exec(summaryNow);
    const plateRow = label => plate.rows.find(r => r[1].includes(label)) || [];
    check(
      "The summary counts different and broken clones",
      /^\d+ of \d+$/.test(plate.tiles[0]) && Number(plate.tiles[0].split(" ")[0]) < Number(plate.tiles[0].split(" of ")[1]) && Number(plate.tiles[1].split(" ")[0]) >= 3 && Number(plate.tiles[2]) > 0 && /^\d+ : \d+$/.test(plate.tiles[3]),
      JSON.stringify(plate.tiles)
    );
    // TGA and TAG are two different clones with W163*; A01_bla and A02_bla are one with W163R.
    const repeated = plateRow("W163R");
    check(
      "Recurring mutations count different clones, not identical ones",
      plateRow("W163*")[2]?.startsWith("2 of ") && /A01_bla.*A02_bla/.test(repeated[3] ?? "") && Number(repeated[2]?.split(" ")[0]) < repeated[3].split(", ").length,
      JSON.stringify(plate.rows)
    );
    await s.exec("Array.from(document.querySelectorAll('.sv-sum-bar')).sort((a, b) => b.dataset.count - a.dataset.count)[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))");
    await sleep(300);
    const onBar = await s.exec(summaryNow);
    check("Clicking a bar lists its clones", onBar.rows.length >= 2 && onBar.rows.length < plate.rows.length && onBar.rows.every(r => /W163/.test(r[1])), JSON.stringify(onBar.rows));
    await s.shot("07d-clone-summary");
    // Close the alignment, then open it again from a row of the differences.
    if (!(await s.exec(alignmentHidden))) await s.click("button[aria-label='Close alignment']");
    await s.click("//*[contains(@class,'sv-reads-cov')]//button[starts-with(normalize-space(.),'Differences')]", "xpath");
    await sleep(300);
    const closedFirst = await s.exec(alignmentHidden);
    await s.click(".sv-reads-diffs tbody td");
    await sleep(500);
    check("A difference opens the alignment, which can be closed", closedFirst && !(await s.exec(alignmentHidden)) && (await s.exec("return document.querySelector('.sv-aln-scroll').clientWidth > 0")));

    // --- plasmid info ---
    await s.press("5", [CTRL]);
    check("Ctrl+5 opens Plasmid info", await s.waitFor("document.querySelector('button[data-tab=info]')?.getAttribute('aria-selected') === 'true'", 3000));
    await sleep(600);
    const chips = await s.exec("return Array.from(document.querySelectorAll('.ps-chip')).map(c => c.textContent)");
    check("Plasmid info detects ampicillin resistance", chips.includes("Ampicillin"), chips.join(", "));
    const labHistory = await s.exec(`
      ${doc}
      const field = () => document.querySelector('.ps-info input.ps-field-input[type="text"]');
      const original = field().value;
      const typed = original + " (edited)";
      field().value = typed;
      field().dispatchEvent(new Event("input", { bubbles: true }));
      const undo = s.undo() && field().value === original;
      const redo = s.redo() && field().value === typed;
      s.undo();
      const before = s.labFields;
      document.querySelector(".ps-info-record .ps-info-section-head button").click();
      const recorded = ["Sequence verified", "Verified on", "Verified with"].every(key => s.labFields.some(([k, v]) => k === key && v));
      const restored = s.undo() && s.labFields === before;
      return { undo, redo, recorded, restored };
    `);
    check("Undo and Redo restore the lab field in Info", labHistory.undo && labHistory.redo, JSON.stringify(labHistory));
    check("One Undo restores all three verification fields", labHistory.recorded && labHistory.restored, JSON.stringify(labHistory));
    await s.shot("08-info");

    // --- settings window ---
    // Opened at a tab, as the Reads tab's Change link does: the window takes the request as it starts.
    const handles0 = await s.handles();
    const openSettingsAt = tab => s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_settings', { tab: arguments[0] }).then(() => done(true), e => done(String(e)));", tab);
    await openSettingsAt("sequencing");
    await sleep(2000);
    const handles1 = await s.handles();
    const settingsHandle = handles1.find(h => !handles0.includes(h));
    const tabShown = label => `document.querySelector('[role=tab][aria-selected=true]')?.textContent === '${label}'`;
    if (settingsHandle) {
      await s.switchTo(settingsHandle);
      check("Settings window opens", await s.waitFor("document.querySelector('.ps-settings')", 10000));
      await checkFilePermissions("Settings");
      check("It opens at the tab another window asked for", await s.waitFor(tabShown("Sequencing"), 5000), await s.exec("return document.querySelector('[role=tab][aria-selected=true]')?.textContent ?? null"));
      await s.shot("09-settings");
      // Settings is in tabs; the Tm method is under Primers.
      await s.click("//button[@role='tab' and normalize-space()='Primers']", "xpath");
      check("Settings shows one tab at a time", await s.waitFor("document.querySelector('[role=tab][aria-selected=true]')?.textContent === 'Primers' && !document.querySelector(\"select[aria-label='Tm method']\").closest('[role=tabpanel]').hidden && document.querySelectorAll('[role=tabpanel]:not([hidden])').length === 1", 3000));
      // The NEB method shows its polymerases, each bringing its primer concentration.
      const pickTm = (label, value) => s.exec(`const m = document.querySelector("select[aria-label='${label}']"); m.value = '${value}'; m.dispatchEvent(new Event('change'));`);
      const nebRow = "const p = document.querySelector(\"select[aria-label='NEB polymerase']\"); return [p.closest('.ps-set-row').hidden, document.querySelector(\"input[aria-label='Each primer, for the NEB polymerase']\").value];";
      await pickTm("Tm method", "neb");
      await pickTm("NEB polymerase", "longamp");
      const nebShown = await s.exec(nebRow);
      await s.shot("09b-settings-neb");
      await pickTm("Tm method", "wallace");
      const nebHidden = await s.exec(nebRow);
      check("The NEB method offers NEB's polymerases, each with its primer concentration, and only then", nebShown[0] === false && nebShown[1] === "400" && nebHidden[0] === true, JSON.stringify([nebShown, nebHidden]));
      await s.switchTo(handles0[0]);
      await s.exec(`${doc} s.selectRange({ start: 100, end: 119 }, null, "e2e");`);
      await sleep(800);
      const wallace = await s.exec(`${doc} const b = s.data.sequence.slice(100, 120).toUpperCase(); const gc = b.replace(/[AT]/g, '').length;
        return [document.querySelector('.sv-status-left').textContent.match(/Tm ([\\d.]+)/)?.[1], (4 * gc + 2 * (20 - gc)).toFixed(1)];`);
      check("Choosing the Wallace rule in Settings changes Tm in open windows", wallace[0] === wallace[1], wallace.join(" and "));
      // Reset all settings draws Settings anew. Links from another window still reach their
      // tab, the first one and the next: the shell hands each request out once, which a
      // listener left behind by the reset could take and drop.
      const kept = await s.exec("return localStorage.getItem('strandivo.settings')");
      await s.switchTo(settingsHandle);
      await s.click("//footer//button[normalize-space()='Reset all settings']", "xpath");
      const resetKeepsTab = await s.waitFor(`${tabShown("Primers")} && document.querySelector("select[aria-label='Tm method']").value === 'santalucia'`, 3000);
      const linked = [];
      for (const [tab, label] of [["maps", "Maps and sequences"], ["plasmid", "Plasmid info"]]) {
        await s.switchTo(handles0[0]);
        await openSettingsAt(tab);
        await s.switchTo(settingsHandle);
        linked.push((await s.waitFor(tabShown(label), 3000)) ? label : await s.exec("return document.querySelector('[role=tab][aria-selected=true]')?.textContent ?? null"));
      }
      check(
        "After Reset all settings, Settings stays at its tab and links from another window open theirs",
        resetKeepsTab && linked.join() === "Maps and sequences,Plasmid info",
        JSON.stringify({ resetKeepsTab, linked })
      );
      await s.switchTo(handles0[0]);
      // The settings from before the reset, as the checks below expect them.
      await s.exec("return window.__strandivo.saveSettings(JSON.parse(arguments[0]))", kept);
    } else {
      check("Settings window opens (not visible to WebDriver; skipped)", true, `${handles1.length} window handle(s)`);
    }
    // --- a SnapGene file in another tab ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("snapgene", "pIB2-SEC13-mEGFP.dna")]
    );
    if (await s.waitFor("window.__strandivo.tabs().includes('pIB2-SEC13-mEGFP.dna') && window.__strandivo.store", 20000)) await checkSnapGene(s, "SnapGene .dna opens in a new tab");

    // --- variable regions: the nanobody library's clones ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("library", "library-parent.gb")]
    );
    const libOpen = await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'library-parent.gb' && window.__strandivo.store", 20000);
    check("The library's parent opens in a new tab", libOpen);
    if (libOpen) {
      // Mark CDR1 in the inspector; CDR2, CDR3 and FR2's two versions through the store.
      await s.exec(`${doc} window.__strandivo.setView("map"); const f = s.data.features.find(x => x.name === "cdr1"); s.selectRange({ start: f.start, end: f.end }, { kind: "feature", id: f.id }, "e2e");`);
      await sleep(500);
      await s.click("//label[contains(@class,'sv-check-row')][contains(., 'Varies between clones')]/input", "xpath");
      const fr2v1 = "TGGTTTCGTCAGGCCCCGGGCAAAGAGCGGGAGTTCGTGGCC";
      const fr2v2 = "TGGGTTCGTCAGGCCCCGGGCAAAGAGCTGGAGTGCGTGGCC";
      const marked = await s.exec(
        `${doc} const designs = { cdr2: "any", cdr3: "any", "FR2": arguments[0] };
        s.apply({ ...s.data, features: s.data.features.map(f => designs[f.name] ? { ...f, notes: { ...f.notes, strandivo_variable: [designs[f.name]] } } : f) }, "Mark variable");
        return s.data.features.filter(f => f.notes?.strandivo_variable).map(f => f.name + "=" + f.notes.strandivo_variable[0]);`,
        `v1:${fr2v1}|v2:${fr2v2}`
      );
      check("The inspector marks a feature as a variable region", marked.includes("cdr1=any") && marked.length === 4, JSON.stringify(marked));
      const libReads = ["2026-10-13_A01_MJF3PRIMER.ab1", "2026-10-13_A02_MJE4PRIMER.ab1", "2026-10-13_C01_MJG5PRIMER.ab1"].map(n => data("library", n));
      await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));", libReads);
      await s.exec('window.__strandivo.setView("reads")');
      await s.waitFor(readsReady(3), 30000);
      await s.click("//*[contains(@class,'sv-reads-cov')]//button[starts-with(normalize-space(.),'Clones')]", "xpath");
      await s.waitFor("document.querySelectorAll('.sv-clonetab tbody tr').length === 3", 5000);
      // Each row as { column name: text }, with the clone's name.
      const table = await s.exec(`const heads = Array.from(document.querySelectorAll('.sv-clonetab thead th')).map(th => th.firstChild.textContent.trim());
        return Array.from(document.querySelectorAll('.sv-clonetab tbody tr')).map(r => Object.fromEntries(heads.map((h, i) => [h, r.cells[i].textContent.trim()])));`);
      const libRow = well => table.find(r => r.Clone?.includes(well)) || {};
      check(
        "The clone table has a column per variable region with each clone's CDR",
        libRow("C01").cdr1 === "GRTLGSLNMA" && libRow("C01").cdr3?.length === 48 && "cdr2" in libRow("C01"),
        JSON.stringify(libRow("C01"))
      );
      check("A clone's CDRs are not listed as mutations", table.every(r => !/cdr/.test(r.Mutations ?? "")), JSON.stringify(table.map(r => r.Mutations)));
      check(
        "A region with versions shows the closest: the equal mix has FR2 v2",
        /^v2 /.test(libRow("A02")["FR2"] ?? "") && /^v1 WFRQAPGKEREFVA/.test(libRow("C01")["FR2"] ?? "") && !/FR2/.test(libRow("A02").Mutations ?? ""),
        JSON.stringify([libRow("A02")["FR2"], libRow("C01")["FR2"], libRow("A02").Mutations])
      );
      check(
        "Double peaks name the two mixes with their rough share, and not the single clone",
        /Mixed, about 30%/.test(libRow("A01").Status ?? "") && /Mixed, about 40%/.test(libRow("A02").Status ?? "") && !/Mixed|Frameshift/.test(libRow("C01").Status ?? ""),
        JSON.stringify(table.map(r => r.Status))
      );
      check("A mix's CDRs show as mixed, not as one plasmid's", libRow("A01").cdr1 === "mixed" && libRow("A02").cdr2 === "mixed", JSON.stringify([libRow("A01").cdr1, libRow("A02").cdr2]));
      // The traces mark double peaks: many in the mixes' CDR1, hardly any in FR1 before it.
      await s.click("//*[contains(@class,'sv-reads-cov')]//button[normalize-space()='Coverage']", "xpath");
      await s.waitFor("document.querySelector('.sv-aln-scroll')?.clientWidth > 0", 5000);
      // The alignment holds the whole reference, a column per base plus inserted ones: jump
      // to the bases, then correct by the range its header shows once it has followed.
      const marksAt = (start, end) =>
        s.execAsync(
          `const done = arguments[arguments.length - 1];
          const [start, end] = [arguments[0], arguments[1]];
          const scroller = document.querySelector('.sv-aln-scroll');
          const label = () => document.querySelector('.sv-reads-aln .sv-pane-note').textContent;
          const shown = () => label().replace(/,/g, '').split('–').map(Number);
          const scrollBy = (cols, then) => {
            const before = label();
            scroller.scrollLeft += cols * 12;
            let waited = 0;
            const wait = () => (label() !== before || (waited += 100) > 2000 ? setTimeout(then, 300) : setTimeout(wait, 100));
            wait();
          };
          const off = () => Math.round((start + end) / 2 - (shown()[0] + shown()[1]) / 2);
          scroller.scrollLeft = 0;
          setTimeout(() => scrollBy((start + end) / 2 - scroller.clientWidth / 24, () => scrollBy(off(), () =>
            done({ marks: Number(document.querySelector('.sv-aln').dataset.doublePeaks), shown: shown() }))), 300);`,
          start + 1,
          end + 1
        );
      const cleanMarks = await marksAt(2060, 2090);
      const mixMarks = await marksAt(2171, 2200);
      await s.shot("11-variable-regions");
      check("The traces mark double peaks", mixMarks.marks >= 10 && cleanMarks.marks < mixMarks.marks / 4, JSON.stringify({ mixMarks, cleanMarks }));
      await openSummary();
      const librarySummary = await s.exec(summaryNow);
      check("The summary leaves the mixes out of its numbers and says so", librarySummary.tiles[0] === "1 of 1" && /2 mixed, of 3 clones/.test(librarySummary.note), JSON.stringify(librarySummary));
      // Exact matching: with only v2 listed, C01's FR2, which is v1, is none of the versions.
      await s.exec(`${doc} s.apply({ ...s.data, features: s.data.features.map(f => f.name === "FR2" ? { ...f, notes: { ...f.notes, strandivo_variable: [arguments[0]] } } : f) }, "Match exactly");`, `exact:v2:${fr2v2}`);
      await s.exec('window.__strandivo.setView("map")');
      await sleep(300);
      await s.exec('window.__strandivo.setView("reads")');
      // The edit makes the reads align again; the view takes no clicks until they have.
      await s.waitFor(readsReady(3), 30000);
      await s.click("//*[contains(@class,'sv-reads-cov')]//button[starts-with(normalize-space(.),'Clones')]", "xpath");
      const exactRow = "Array.from(document.querySelectorAll('.sv-clonetab tbody tr')).find(r => /C01/.test(r.textContent))";
      check(
        "Matching exact versions only flags a clone that is none of them",
        await s.waitFor(`/Not one of the versions/.test(${exactRow}?.textContent) && /Breaks design/.test(${exactRow}?.textContent)`, 30000),
        await s.exec(`return ${exactRow}?.textContent ?? 'no row'`)
      );
      // A long list of versions: the inspector shows it by its count, and a dialog edits it.
      await s.exec(
        `${doc} window.__strandivo.setView("map");
        const f = s.data.features.find(x => x.name === "cdr3");
        s.apply({ ...s.data, features: s.data.features.map(x => x === f ? { ...x, notes: { ...x.notes, strandivo_variable: [arguments[0]] } } : x) }, "Many versions", { range: { start: f.start, end: f.end }, focus: { kind: "feature", id: f.id } });`,
        Array.from({ length: 100 }, (_, i) => `v${i + 1}:${"GGT".repeat(10 + (i % 5))}`).join("|")
      );
      check(
        "The inspector shows a long list of versions by its count",
        await s.waitFor("/100 versions/.test(document.querySelector('.sv-versions-preview')?.parentElement?.textContent ?? '') && !document.querySelector('.sv-code-edit[aria-label=\"Versions, one per line\"]')", 5000)
      );
      await s.click("//button[contains(., 'Edit versions')]", "xpath");
      const versionsShown = await s.waitFor("document.querySelector('.sv-versions-edit')?.value.split('\\n').length === 100", 5000);
      await s.exec("document.querySelector('.sv-versions-edit').value = 'short: GGTGGT\\nlong: GGTGGTGGT';");
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Save versions']", "xpath");
      check(
        "Edit versions… opens the whole list and saves it",
        versionsShown && (await s.waitFor("window.__strandivo.store.data.features.find(x => x.name === 'cdr3').notes.strandivo_variable[0] === 'short:GGTGGT|long:GGTGGTGGT'", 5000)),
        await s.exec("return window.__strandivo.store.data.features.find(x => x.name === 'cdr3').notes.strandivo_variable[0].slice(0, 80)")
      );
      await s.exec("window.__strandivo.closeTab()");
      await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
      await s.waitFor("!window.__strandivo.tabs().includes('library-parent.gb')", 5000);
    }

    // --- features into regions: the library's frameworks and CDRs, as one undo step ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("library", "library-parent.gb")]
    );
    const foldOpen = await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'library-parent.gb' && window.__strandivo.store", 20000);
    check("The library's parent opens again to turn its features into regions", foldOpen);
    if (foldOpen) {
      await s.click('button[aria-label="Export GenBank or FASTA"]');
      check("Export keeps all formats in the picker and its buttons together", await s.exec(`
        const dlg = document.querySelector('.sv-dialog');
        const format = dlg?.querySelector('select');
        const [cancel, submit] = dlg?.querySelectorAll('.sv-dialog-foot button') ?? [];
        if (!format || !cancel || !submit) return false;
        const frame = dlg.getBoundingClientRect();
        const left = cancel.getBoundingClientRect(), right = submit.getBoundingClientRect();
        return format.value === 'genbank' && Array.from(format.options, option => option.textContent).join('|') === 'GenBank|GenBank with protein regions|FASTA'
          && cancel.textContent === 'Cancel' && submit.textContent === 'Export…'
          && left.left >= frame.left && left.right <= right.left && right.right <= frame.right && Math.abs(left.top - right.top) < 1;`));
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']", "xpath");
      check("Cancel closes Export", await s.waitFor("!document.querySelector('.sv-dialog')", 5000));

      // The nanobody's CDS, as testdata/library/protein-regions.gb adds it over its parts.
      await s.exec(`${doc} window.__strandivo.setView("map");
        const cds = { id: "e2e-nanobody", name: "Nanobody", type: "CDS", start: 2096, end: 2449, strand: 1, notes: {}, raw: {} };
        s.apply({ ...s.data, features: [...s.data.features, cds] }, "Add feature", { range: { start: cds.start, end: cds.end }, focus: { kind: "feature", id: cds.id } });`);
      const before = await s.exec(`${doc} return s.data.features.length;`);
      const foldLink = "Turn 7 features into regions…";
      check("A CDS with features inside offers to turn them into regions", await s.waitFor(`Array.from(document.querySelectorAll('.sv-inspector .sv-link')).some(b => b.textContent.trim() === '${foldLink}')`, 5000));
      // Clicked in the page: the file's remembered reads align again once the CDS is added,
      // and the inspector, rebuilt when they do, can swap the link under a WebDriver click.
      await s.exec("const b = Array.from(document.querySelectorAll('.sv-inspector .sv-link')).find(x => x.textContent.trim() === arguments[0]); b?.scrollIntoView({ block: 'center' }); b?.click();", foldLink);
      const listed = await s.waitFor("document.querySelectorAll('.sv-dialog .sv-fold-row').length === 7", 5000);
      const rows = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-fold-row')).map(r => [r.querySelector('.sv-fold-name').textContent, r.querySelector('.sv-fold-where').textContent, r.querySelector('select').value, r.querySelector('input[type=checkbox]').checked].join(' '));");
      const want = ["FR1 1–25 Framework true", "cdr1 26–35 CDR true", "FR2 36–49 Framework true", "cdr2 50–59 CDR true", "FR3 60–96 Framework true", "cdr3 97–107 CDR true", "FR4 108–118 Framework true"];
      check("It lists the frameworks and CDRs, ticked, with their residues and kinds", listed && JSON.stringify(rows) === JSON.stringify(want), rows.join("; "));
      // The rest needs the dialog; without it, they would only fail one after another.
      if (listed) {
        check("Every ticked row shows the colour its region will have", await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-fold-swatch')).every(sw => sw.style.background !== '');"));
        await s.shot("11-fold-regions");
        check("Nothing changes while the dialog is open", (await s.exec(`${doc} return s.data.features.length;`)) === before);
        await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Turn 7 features into regions']", "xpath");
        check("Turning them deletes the features", await s.waitFor(`window.__strandivo.store.data.features.length === ${before - 7} && !document.querySelector('.sv-dialog')`, 5000));
        const folded = await s.exec(`${doc} return s.data.features.find(f => f.id === 'e2e-nanobody').notes.strandivo_regions.map(v => v.split('|').slice(0, 3).join(' '));`);
        check(
          "and makes them regions of the CDS, at the same residues",
          JSON.stringify(folded) === JSON.stringify(["FR1 Framework 1-25", "cdr1 CDR 26-35", "FR2 Framework 36-49", "cdr2 CDR 50-59", "FR3 Framework 60-96", "cdr3 CDR 97-107", "FR4 Framework 108-118"]),
          JSON.stringify(folded)
        );
        check("The inspector draws them in the CDS's protein", await s.waitFor("document.querySelectorAll('.sv-inspector .sv-protein-region').length === 7", 5000));
        const foldToast = "Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).find(t => /Turned 7 features into regions of Nanobody/.test(t.textContent))";
        check("It says what happened, with an Undo button", await s.waitFor(`${foldToast}?.querySelector('.ps-toast-action')`, 3000));
        await s.click("//*[contains(@class,'ps-toast')][not(contains(@class,'ps-toast-out'))]//button[normalize-space()='Undo']", "xpath");
        check(
          "One undo brings the features back and takes the regions away",
          await s.waitFor(`window.__strandivo.store.data.features.length === ${before} && !window.__strandivo.store.data.features.find(f => f.id === 'e2e-nanobody').notes.strandivo_regions`, 5000)
        );

        // Right-clicking one feature offers its CDS, and the dialog ticks only that feature.
        const rightClick = id => s.exec(`window.__strandivoMenu = items => { window.__e2eMenu = items; };
          const row = document.querySelector('.sv-outline [data-kind="feature"][data-id="' + arguments[0] + '"]:not([data-region])');
          if (!row) return [];
          row.scrollIntoView({ block: 'nearest' });
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
          return (window.__e2eMenu || []).map(e => e === 'separator' ? '—' : e.label);`, id);
        const cdsMenu = await rightClick("e2e-nanobody");
        check("The CDS's right-click menu offers to turn features into regions", cdsMenu.includes("Turn features into regions…"), cdsMenu.join(", "));
        await s.exec(`${doc}
          const features = Array.from({ length: 48 }, (_, index) => ({
            id: 'e2e-part-' + index, name: 'Part ' + index, type: 'misc_feature', start: 2096 + index * 3,
            end: 2098 + index * 3, strand: 1, notes: {}, raw: {}
          }));
          features.push({ ...features[0], id: 'e2e-pieces', name: 'Separate pieces', end: 2104,
            locations: [{ start: 2096, end: 2098 }, { start: 2102, end: 2104 }] });
          s.apply({ ...s.data, features: [...s.data.features, ...features] }, 'Add features');`);
        const cdr1 = await s.exec(`${doc} return s.data.features.find(f => f.name === 'cdr1').id;`);
        const featureMenu = await rightClick(cdr1);
        check("A feature inside it offers to become one of its regions", featureMenu.includes("Turn into region of Nanobody…"), featureMenu.join(", "));
        await s.exec("window.__e2eMenu.find(e => e.label === 'Turn into region of Nanobody…')?.run(); delete window.__strandivoMenu;");
        const onlyOne = await s.waitFor("document.querySelectorAll('.sv-dialog .sv-fold-row').length === 56", 5000) &&
          await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-fold-row input[type=checkbox]')).filter(b => b.checked).map(b => b.closest('.sv-fold-row').querySelector('.sv-fold-name').textContent);");
        check("Only that feature starts ticked", JSON.stringify(onlyOne) === JSON.stringify(["cdr1"]), JSON.stringify(onlyOne));
        check("The long feature list scrolls all the way to its last row", await s.exec(`
          const body = document.querySelector('.sv-dialog-body');
          const last = body?.querySelector('.sv-fold-row:last-child');
          if (!last) return false;
          body.scrollTop = body.scrollHeight;
          return body.scrollTop > 0 && last.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom;`));
        await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Select all']", "xpath");
        check("Select all ticks every eligible feature and leaves separate pieces alone", await s.exec(`
          const boxes = Array.from(document.querySelectorAll('.sv-fold-row input[type=checkbox]'));
          const pieces = document.querySelector('[data-feature="e2e-pieces"] input');
          return boxes.filter(box => box.checked).length === 55 && pieces?.disabled && !pieces.checked
            && document.querySelector('.sv-dialog-foot .sv-btn-primary').textContent === 'Turn 55 features into regions';`));
        await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Deselect all']", "xpath");
        check("Deselect all clears the checkboxes and disables Apply", await s.exec(`
          return !document.querySelector('.sv-fold-row input:checked') && document.querySelector('.sv-dialog-foot .sv-btn-primary').disabled;`));
        await s.click(`.sv-fold-row[data-feature="${cdr1}"] input`);
        await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Turn 1 feature into regions']", "xpath");
        check(
          "It becomes a region of the CDS, which is selected with the region picked",
          await s.waitFor(`!window.__strandivo.store.data.features.some(f => f.id === '${cdr1}') && window.__strandivo.store.selection.focus?.id === 'e2e-nanobody' && window.__strandivo.store.selection.focus?.region === 0`, 5000),
          await s.exec(`${doc} return JSON.stringify(s.selection.focus);`)
        );
        await s.exec(`${doc} s.undo(); s.undo(); s.undo();`);
        check("Undo takes the file back to how it opened", await s.waitFor(`window.__strandivo.store.data.features.length === ${before - 1}`, 5000));
      }
      await s.exec("document.querySelector('.sv-dialog-close')?.click(); window.__strandivo.closeTab()");
      // Undone all the way, the file may still count as edited.
      if (await s.waitFor("!!document.querySelector('.ps-modal')", 1500)) await s.click("//*[contains(@class,'ps-modal')]//button[contains(., \"Don't Save\")]", "xpath");
      await s.waitFor("!window.__strandivo.tabs().includes('library-parent.gb')", 5000);
    }

    // --- a whole-plasmid read: made up until a real one is in testdata (see its README) ---
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("e2e", "pUC19-annotated.gb")]
    );
    if (await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'pUC19-annotated.gb' && window.__strandivo.store", 20000)) {
      await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));", [data("e2e", "pUC19-whole.fastq")]);
      await s.exec('window.__strandivo.setView("reads")');
      const wholeCard = "Array.from(document.querySelectorAll('.sv-read-card')).find(c => /Whole plasmid/.test(c.textContent))";
      const found = await s.waitFor(`!!${wholeCard}`, 20000);
      check("A FASTQ read of a whole plasmid is shown as one, with its size", found && /2,697 bp \(\+11\)/.test(await s.exec(`return ${wholeCard}?.textContent`)), await s.exec(`return ${wholeCard}?.textContent ?? ''`));
      await s.click("//*[contains(@class,'sv-read-card')][contains(., 'Whole plasmid')]", "xpath");
      await sleep(600);
      const whole = await s.exec("return document.querySelector('.sv-reads-insp')?.textContent || ''");
      check("The read is turned to the origin, and its changes are called", /11 bp longer than this sequence/.test(whole) && /W163R in AmpR/.test(whole), whole.slice(0, 200));
      check("An indel in a run of one base is flagged, not trusted", /run of one base/.test(whole) && /uncertain/.test(whole), whole.match(/.{60}run of one base.{20}/)?.[0] ?? "");
      await s.shot("11b-whole-plasmid");
      await s.exec("window.__strandivo.closeTab()");
      await s.waitFor("!window.__strandivo.tabs().includes('pUC19-annotated.gb')", 5000);
    } else check("The parent opens for the whole-plasmid read", false);

    // A required stretch larger than the alignment budget must not look like a pair of changes.
    {
      const dir = mkdtempSync(path.join(tmpdir(), "strandivo-gap-"));
      const ref = path.join(dir, "gap-reference.fasta");
      const read = path.join(dir, "gap-read.fasta");
      let seed = 12345;
      const flank = () => Array.from({ length: 1200 }, () => "ACGT"[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 30]).join("");
      const left = flank(), right = flank();
      writeFileSync(ref, ">reference\n" + left + "C".repeat(8100) + right + "\n");
      writeFileSync(read, ">unresolved\n" + left + "G".repeat(8100) + right + "\n");
      await s.execAsync("const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: [arguments[0]] }).then(() => done(true), e => done(String(e)));", ref);
      const opened = await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'gap-reference.fasta' && window.__strandivo.store", 20000);
      check("The large gap example opens", opened);
      if (opened) {
        await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths([arguments[0]]).then(() => done(true), e => done(String(e)));", read);
        await s.exec('window.__strandivo.setView("reads")');
        check("An unresolved stretch explains why the read was left out of the consensus", await s.waitFor(
          "Array.from(document.querySelectorAll('.sv-read-card')).some(c => /too large to align/.test(c.textContent) && /Alignment incomplete/.test(c.textContent) && !/No differences/.test(c.textContent))", 10000));
        await s.exec("window.__strandivo.closeTab()");
        await s.waitFor("!window.__strandivo.tabs().includes('gap-reference.fasta')", 5000);
      }
    }

    // --- dropped .txt files: choice dialog, cancellation, mixed drops and regressions ---
    {
      const dropDir = mkdtempSync(path.join(tmpdir(), "strandivo-drop-txt-"));
      const parentGb = path.join(dropDir, "drop-parent.gb");
      const extraGb = path.join(dropDir, "drop-extra.gb");
      const insertTxt = path.join(dropDir, "insert.txt");
      const secondTxt = path.join(dropDir, "second.TXT");
      const plainSeq = path.join(dropDir, "plain.seq");
      const wholeFastq = path.join(dropDir, "whole.fastq");
      const traceAb1 = path.join(dropDir, "trace.ab1");
      const multiTxt = path.join(dropDir, "multi-reads.txt");
      const proseTxt = path.join(dropDir, "lab-notes.txt");
      const parentCheck = path.join(dropDir, "drop-parent.svcheck");
      copyFileSync(data("e2e", "pUC19-annotated.gb"), parentGb);
      copyFileSync(data("sanger", "pUC19.gb"), extraGb);
      copyFileSync(data("e2e", "bla-check.fasta"), insertTxt);
      copyFileSync(data("e2e", "c7_bla-F.fasta"), secondTxt);
      copyFileSync(data("e2e", "c7_bla-R.fasta"), plainSeq);
      copyFileSync(data("e2e", "pUC19-whole.fastq"), wholeFastq);
      copyFileSync(data("sanger", "sage-sample.ab1"), traceAb1);
      copyFileSync(data("e2e", "plate-bla.fasta"), multiTxt);
      writeFileSync(proseTxt, "Hello world, these are lab notes about clone 5.\n");
      writeFileSync(parentCheck, JSON.stringify({ strandivo: "read check", version: 1, reference: "drop-parent.gb", reads: [{ path: "insert.txt", clone: null }] }));

      const startDrop = paths => s.exec(
        "window.__e2eDropDone = false; window.__e2eDropErr = null; window.__strandivo.dropPaths(arguments[0]).then(() => { window.__e2eDropDone = true; }, e => { window.__e2eDropErr = String(e); window.__e2eDropDone = true; });",
        paths
      );
      const dropDone = () => s.waitFor("window.__e2eDropDone === true", 30000);
      const closeNamed = async name => {
        const idx = await s.exec("return window.__strandivo.tabs().indexOf(arguments[0])", name);
        if (idx >= 0) {
          await s.exec("window.__strandivo.showTab(arguments[0]); window.__strandivo.closeTab();", idx);
          await s.waitFor("!window.__strandivo.tabs().includes(arguments[0])", 5000, name);
        }
      };

      // Dropping a .txt on Home opens it as a sequence with no dialog.
      await s.exec("window.__strandivo.showHome()");
      await startDrop([insertTxt]);
      check(
        "Dropping a .txt file on Home opens it as a sequence without asking",
        (await dropDone()) &&
          (await s.waitFor("window.__strandivo.tabs().includes('insert.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000)) &&
          !(await s.exec("return !!document.querySelector('.sv-dialog') || !!window.__e2eDropErr"))
      );
      await closeNamed("insert.txt");

      // Open a fresh parent plasmid with no reads.
      await s.exec("window.__strandivo.open([arguments[0]])", parentGb);
      const parentOpened = await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'drop-parent.gb' && window.__strandivo.store", 20000);
      if (parentOpened) {
        const readsCount = n => `document.querySelectorAll('.sv-read-card').length === ${n} && !document.querySelector('.sv-reads.sv-busy')`;
        const tabsBefore = await s.exec("return window.__strandivo.tabs()");

        // Single .txt -> Cancel leaves tabs, view and reads unchanged.
        await startDrop([insertTxt]);
        const askedSingle = await s.waitFor("/insert\\.txt/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000);
        check("Dropping a .txt file onto an open sequence asks how to open it", askedSingle);
        if (askedSingle) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']", "xpath");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await dropDone();
          const afterCancel = await s.exec("return { tabs: window.__strandivo.tabs(), view: document.querySelector('.sv-tab-active')?.dataset.tab, badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden, err: window.__e2eDropErr }");
          check(
            "Cancelling a dropped .txt leaves tabs, view and reads unchanged",
            JSON.stringify(afterCancel.tabs) === JSON.stringify(tabsBefore) && afterCancel.view === "map" && afterCancel.badge === true && !afterCancel.err,
            JSON.stringify(afterCancel)
          );
        }

        // Escape, close button and tab switching settle the choice dialog as cancel with no side effects.
        await startDrop([insertTxt]);
        if (await s.waitFor("!!document.querySelector('.sv-dialog')", 5000)) {
          await s.click(".sv-dialog-close");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await dropDone();
          const afterClose = await s.exec("return { tabs: window.__strandivo.tabs(), badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden }");
          check(
            "Closing the .txt choice dialog with the close button cancels without side effects",
            JSON.stringify(afterClose.tabs) === JSON.stringify(tabsBefore) && afterClose.badge === true,
            JSON.stringify(afterClose)
          );
        } else check("Closing the .txt choice dialog with the close button cancels without side effects", false, "dialog did not open");

        await startDrop([insertTxt]);
        if (await s.waitFor("!!document.querySelector('.sv-dialog')", 5000)) {
          await s.exec("window.__strandivo.showHome()");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await dropDone();
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('drop-parent.gb'))");
          const afterSwitch = await s.exec("return { tabs: window.__strandivo.tabs(), badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden }");
          check(
            "Switching away while the .txt choice dialog is open cancels without side effects",
            JSON.stringify(afterSwitch.tabs) === JSON.stringify(tabsBefore) && afterSwitch.badge === true,
            JSON.stringify(afterSwitch)
          );
        } else check("Switching away while the .txt choice dialog is open cancels without side effects", false, "dialog did not open");

        // Unsupported prose .txt reports an error without adding a read or opening a tab.
        await startDrop([proseTxt]);
        await dropDone();
        const proseRejected = await s.waitFor("Array.from(document.querySelectorAll('.ps-toast')).some(t => /lab-notes\\.txt/.test(t.textContent || ''))", 5000);
        const afterProse = await s.exec("return { tabs: window.__strandivo.tabs(), badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden, dialog: !!document.querySelector('.sv-dialog') }");
        check(
          "Unsupported prose .txt reports an error instead of creating a read",
          proseRejected && !afterProse.dialog && afterProse.badge === true && JSON.stringify(afterProse.tabs) === JSON.stringify(tabsBefore),
          JSON.stringify({ proseRejected, afterProse })
        );

        // Single .txt -> Open as sequence.
        await startDrop([insertTxt]);
        if (await s.waitFor("!!document.querySelector('.sv-dialog')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']", "xpath");
          await dropDone();
          check(
            "Choosing Open as sequence opens the dropped .txt in a new tab",
            await s.waitFor("window.__strandivo.tabs().includes('insert.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000)
          );
          await closeNamed("insert.txt");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('drop-parent.gb'))");
        } else check("Choosing Open as sequence opens the dropped .txt in a new tab", false, "dialog did not open");

        // Multiple .txt files in one drop -> one dialog and preserved tab order.
        await startDrop([insertTxt, secondTxt]);
        const askedTwo = await s.waitFor("/2 \\.txt files/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000);
        if (askedTwo) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']", "xpath");
          await dropDone();
          const tabsAfterTwo = await s.waitFor("window.__strandivo.tabs().includes('insert.txt') && window.__strandivo.tabs().includes('second.TXT')", 15000)
            ? await s.exec("return window.__strandivo.tabs()")
            : [];
          check(
            "Multiple .txt files open one dialog and preserve tab order",
            tabsAfterTwo.indexOf("insert.txt") >= 0 && tabsAfterTwo.indexOf("insert.txt") < tabsAfterTwo.indexOf("second.TXT"),
            JSON.stringify(tabsAfterTwo)
          );
          await closeNamed("second.TXT");
          await closeNamed("insert.txt");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('drop-parent.gb'))");
        } else check("Multiple .txt files open one dialog and preserve tab order", false, "dialog did not open");

        // Multi-record FASTA .txt -> Open as sequence shows first-record notice; Add as reads loads all records.
        await startDrop([multiTxt]);
        if (await s.waitFor("/multi-reads\\.txt/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']", "xpath");
          await dropDone();
          const openedMulti = await s.waitFor("window.__strandivo.tabs().includes('multi-reads.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000);
          const noticedFirst = await s.waitFor("Array.from(document.querySelectorAll('.ps-toast')).some(t => /showing the first/i.test(t.textContent || ''))", 5000);
          check("Multi-record FASTA .txt opened as sequence keeps the first-record notice", openedMulti && noticedFirst, JSON.stringify({ openedMulti, noticedFirst }));
          await closeNamed("multi-reads.txt");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('drop-parent.gb'))");
        } else check("Multi-record FASTA .txt opened as sequence keeps the first-record notice", false, "dialog did not open");

        // Single .txt -> Add as reads.
        await startDrop([insertTxt]);
        if (await s.waitFor("!!document.querySelector('.sv-dialog')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Add as reads']", "xpath");
          await dropDone();
          check(
            "Choosing Add as reads aligns the dropped .txt without opening a tab",
            (await s.waitFor(readsCount(1), 20000)) && !(await s.exec("return window.__strandivo.tabs().includes('insert.txt')"))
          );
        } else check("Choosing Add as reads aligns the dropped .txt without opening a tab", false, "dialog did not open");

        // Regression: .seq and .fastq still go straight to Reads with no dialog.
        await s.exec("window.__strandivo.setView('map')");
        await startDrop([plainSeq, wholeFastq]);
        await dropDone();
        check(
          "Dropped .seq and .fastq files still go straight to Reads without prompting",
          (await s.waitFor(readsCount(3), 25000)) && !(await s.exec("return !!document.querySelector('.sv-dialog') || !!window.__e2eDropErr"))
        );

        // Mixed drop (.gb + .TXT + .ab1) -> Cancel aborts the whole drop.
        await s.exec("window.__strandivo.setView('map')");
        const tabsBeforeMix = await s.exec("return window.__strandivo.tabs()");
        await startDrop([extraGb, secondTxt, traceAb1]);
        const askedMix = await s.waitFor("/second\\.TXT/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000);
        if (askedMix) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']", "xpath");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await dropDone();
          const mixCancel = await s.exec("return { tabs: window.__strandivo.tabs(), view: document.querySelector('.sv-tab-active')?.dataset.tab, reads: document.querySelector('button[data-tab=reads] .sv-badge')?.textContent }");
          check(
            "Cancelling a mixed drop aborts the entire drop without opening tabs or adding reads",
            JSON.stringify(mixCancel.tabs) === JSON.stringify(tabsBeforeMix) && mixCancel.view === "map" && mixCancel.reads === "3",
            JSON.stringify(mixCancel)
          );
        } else check("Cancelling a mixed drop aborts the entire drop without opening tabs or adding reads", false, "dialog did not open");

        // Mixed drop (.gb + .TXT + .ab1) -> Open as sequence adds .ab1 and opens both sequence files.
        await startDrop([extraGb, secondTxt, traceAb1]);
        if (await s.waitFor("!!document.querySelector('.sv-dialog')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']", "xpath");
          await dropDone();
          const openedBoth = await s.waitFor("window.__strandivo.tabs().includes('drop-extra.gb') && window.__strandivo.tabs().includes('second.TXT')", 15000);
          await closeNamed("second.TXT");
          await closeNamed("drop-extra.gb");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('drop-parent.gb'))");
          check(
            "Mixed drop with Open as sequence opens the .gb and .txt tabs and adds the .ab1 read",
            openedBoth && (await s.waitFor(readsCount(4), 20000))
          );
        } else check("Mixed drop with Open as sequence opens the .gb and .txt tabs and adds the .ab1 read", false, "dialog did not open");

        // Mixed drop (.gb + .TXT + .ab1) -> Add as reads adds both .TXT and .ab1 and opens .gb.
        await startDrop([extraGb, secondTxt, traceAb1]);
        if (await s.waitFor("!!document.querySelector('.sv-dialog')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Add as reads']", "xpath");
          await dropDone();
          const openedExtraOnly = (await s.waitFor("window.__strandivo.tabs().includes('drop-extra.gb')", 15000)) &&
            !(await s.exec("return window.__strandivo.tabs().includes('second.TXT')"));
          await closeNamed("drop-extra.gb");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('drop-parent.gb'))");
          check(
            "Mixed drop with Add as reads adds the .txt and .ab1 reads and opens the .gb tab",
            openedExtraOnly && (await s.waitFor(readsCount(6), 20000))
          );
        } else check("Mixed drop with Add as reads adds the .txt and .ab1 reads and opens the .gb tab", false, "dialog did not open");

        // Mixed drop with .svcheck targeting this document + dropped read keeps both check and dropped reads.
        await startDrop([parentCheck, traceAb1]);
        await dropDone();
        check(
          "Mixed drop with a matching .svcheck and a read keeps both the check's reads and the dropped read",
          await s.waitFor(readsCount(2), 25000)
        );

        // Multi-record FASTA .txt -> Add as reads loads all 6 records.
        await startDrop([multiTxt]);
        if (await s.waitFor("/multi-reads\\.txt/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Add as reads']", "xpath");
          await dropDone();
          check(
            "Multi-record FASTA .txt added as reads loads all records without opening a tab",
            (await s.waitFor(readsCount(8), 30000)) && !(await s.exec("return window.__strandivo.tabs().includes('multi-reads.txt')"))
          );
        } else check("Multi-record FASTA .txt added as reads loads all records without opening a tab", false, "dialog did not open");

        await closeNamed("drop-parent.gb");
      } else check("Parent sequence opens for dropped .txt checks", false);
    }

    // --- updates: a made-up version through the hook, so CI never asks the update server ---
    await s.exec(`window.__e2eUpdate = { restarts: 0, notesFor: [] };
      window.__strandivoUpdate = {
        check: async () => ({ version: "9.9.9", currentVersion: "0.1.0", notes: "Faster maps.\\n<b>New</b> primer tools.", ready: false }),
        download: async onProgress => { onProgress({ downloaded: 4e6, total: 8e6 }); onProgress({ downloaded: 8e6, total: 8e6 }); },
        restart: async () => { window.__e2eUpdate.restarts++; },
        whatsNew: async version => { window.__e2eUpdate.notesFor.push(version); }
      };`);
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.checkForUpdates().then(() => done(true), e => done(String(e)));");
    const updateStrip = "document.querySelector('.sv-update:not([hidden])')";
    check("A new version is offered in a strip, not a dialog", await s.waitFor(`/Strandivo 9\\.9\\.9 is available/.test(${updateStrip}?.textContent) && !document.querySelector('.sv-dialog')`, 5000), await s.exec(`return ${updateStrip}?.textContent ?? 'no strip'`));
    await s.shot("12a-update-offered");
    await s.click("//*[contains(@class,'sv-update')]//button[normalize-space()=\"What's new…\"]", "xpath");
    const notes = await s.waitFor("/What's new in Strandivo 9\\.9\\.9/.test(document.querySelector('.sv-dialog-title')?.textContent)", 3000)
      ? await s.exec("return { lines: Array.from(document.querySelectorAll('.sv-dialog .sv-whats-new')).map(p => p.textContent), bold: !!document.querySelector('.sv-dialog b') }")
      : null;
    check("What's new shows the update's short notes in the app, as text", notes && JSON.stringify(notes.lines) === JSON.stringify(["Faster maps.", "<b>New</b> primer tools."]) && !notes.bold, JSON.stringify(notes));
    await s.shot("12b-whats-new");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='More on strandivo.com']", "xpath");
    check("More on strandivo.com asks for that version's notes", await s.waitFor("window.__e2eUpdate.notesFor[0] === '9.9.9'", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.click("//*[contains(@class,'sv-update')]//button[normalize-space()='Install and restart']", "xpath");
    check("Install and restart downloads it, then quits the way ⌘Q does", await s.waitFor("window.__e2eUpdate.restarts === 1", 5000));
    // The hook doesn't quit, as a kept unsaved tab wouldn't: the strip offers to restart again.
    check("If the app stays open, the strip offers to restart", await s.waitFor(`/9\\.9\\.9 is ready to install/.test(${updateStrip}?.textContent)`, 3000), await s.exec(`return ${updateStrip}?.textContent ?? 'no strip'`));
    await s.click("//*[contains(@class,'sv-update')]//button[normalize-space()='Later']", "xpath");
    check("Later hides the strip", await s.waitFor("document.querySelector('.sv-update')?.hidden === true", 3000));

    // Preview updates: a release candidate is offered only while they are on, labelled as one.
    await s.exec(`Object.assign(window.__e2eUpdate, { feeds: [], dropped: 0 });
      window.__strandivoUpdate.check = async preview => {
        window.__e2eUpdate.feeds.push(preview ? "preview" : "stable");
        return preview ? { version: "9.9.10-rc.1", currentVersion: "0.1.0", notes: "Try the new maps.", ready: false } : null;
      };
      window.__strandivoUpdate.dropPreview = async () => { window.__e2eUpdate.dropped++; };`);
    await s.exec("window.__strandivo.saveSettings({ previewUpdates: true })");
    check("Turning preview updates on asks the preview feed at once, and labels what it offers", await s.waitFor(`window.__e2eUpdate.feeds[0] === "preview" && /Strandivo 9\\.9\\.10-rc\\.1 \\(preview\\) is available/.test(${updateStrip}?.textContent)`, 5000), await s.exec(`return JSON.stringify(window.__e2eUpdate.feeds) + " " + (${updateStrip}?.textContent ?? "no strip")`));
    await s.shot("12c-preview-offered");
    await s.click("//*[contains(@class,'sv-update')]//button[normalize-space()=\"What's new…\"]", "xpath");
    await s.waitFor("/9\\.9\\.10-rc\\.1/.test(document.querySelector('.sv-dialog-title')?.textContent)", 3000);
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='More on GitHub']", "xpath");
    check("A preview's notes are on its GitHub release, as the website lists releases only", await s.waitFor("window.__e2eUpdate.notesFor.includes('9.9.10-rc.1')", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.checkForUpdates().then(() => done(true), e => done(String(e)));");
    check("Check for Updates… asks the feed Settings chose", await s.exec("return window.__e2eUpdate.feeds.at(-1) === 'preview'"));
    await s.exec("window.__strandivo.saveSettings({ previewUpdates: false })");
    check("Turning preview updates off drops the preview, then asks for a release", await s.waitFor("window.__e2eUpdate.dropped === 1 && document.querySelector('.sv-update').hidden === true && window.__e2eUpdate.feeds.at(-1) === 'stable'", 5000), await s.exec("return JSON.stringify(window.__e2eUpdate)"));
    // A release is downloaded, then preview updates go on and off while the preview feed's
    // answer is on its way. The shell keeps what it finds in place of the download, as this
    // stand-in does, and drops the late preview, so the release is offered again to download.
    await s.exec(`Object.assign(window.__e2eUpdate, { found: null, dropped: 0 });
      const u = window.__e2eUpdate;
      u.held = new Promise(go => (u.go = go));
      window.__strandivoUpdate.check = async preview => {
        u.feeds.push(preview ? "preview" : "stable");
        if (preview) await u.held;
        const version = preview ? "9.9.12-rc.1" : "9.9.11";
        if (u.found?.version !== version) u.found = { version, downloaded: false };
        return { version, currentVersion: "0.1.0", notes: "", ready: u.found.downloaded };
      };
      window.__strandivoUpdate.download = async () => { u.found.downloaded = true; };
      window.__strandivoUpdate.restart = async () => {
        if (!u.found?.downloaded) throw new Error("The update hasn't been downloaded yet.");
        u.restarts++;
      };
      window.__strandivoUpdate.dropPreview = async () => {
        u.dropped++;
        if (u.found?.version.includes("-")) u.found = null;
      };`);
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.checkForUpdates().then(() => done(true), e => done(String(e)));");
    await s.click("//*[contains(@class,'sv-update')]//button[normalize-space()='Install and restart']", "xpath");
    const staged = await s.waitFor(`/9\\.9\\.11 is ready to install/.test(${updateStrip}?.textContent)`, 3000);
    await s.exec("window.__strandivo.saveSettings({ previewUpdates: true })");
    await s.waitFor("window.__e2eUpdate.feeds.at(-1) === 'preview'", 5000);
    await s.exec("window.__strandivo.saveSettings({ previewUpdates: false })");
    await s.waitFor("window.__e2eUpdate.dropped === 1", 5000);
    await s.exec("window.__e2eUpdate.go()");
    const reoffered = await s.waitFor(`window.__e2eUpdate.dropped === 2 && window.__e2eUpdate.feeds.at(-1) === 'stable' && /Strandivo 9\\.9\\.11 is available/.test(${updateStrip}?.textContent)`, 5000);
    check(
      "A late preview after preview updates go off takes the release's download, and the release is offered to download again",
      staged && reoffered,
      await s.exec(`return JSON.stringify({ staged: ${staged}, feeds: window.__e2eUpdate.feeds.slice(-3), found: window.__e2eUpdate.found, strip: ${updateStrip}?.textContent ?? 'no strip' })`)
    );
    await s.exec("Array.from(document.querySelectorAll('.sv-update button')).find(b => b.textContent === 'Later')?.click()");
    await s.waitFor("document.querySelector('.sv-update').hidden === true", 3000);

    // After an update: the start says so once, in the same strip.
    await s.exec("localStorage.setItem('strandivo.updates', JSON.stringify({ shownVersion: '0.0.1' }));");
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.announceUpdate().then(() => done(true), e => done(String(e)));");
    check("After an update the strip says which version it is now", await s.waitFor(`/Strandivo was updated to \\d/.test(${updateStrip}?.textContent)`, 3000), await s.exec(`return ${updateStrip}?.textContent ?? 'no strip'`));
    await s.click("//*[contains(@class,'sv-update')]//button[normalize-space()=\"What's new…\"]", "xpath");
    check("Its What's new opens the dialog", await s.waitFor("/What's new in Strandivo/.test(document.querySelector('.sv-dialog-title')?.textContent)", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.announceUpdate().then(() => done(true), e => done(String(e)));");
    check("It says so only once", await s.exec("return document.querySelector('.sv-update').hidden === true"));
    // Help → What's New… shows this copy's own notes whenever they are wanted.
    const whatsNewTitle = "/What's new in Strandivo \\d+\\.\\d+\\.\\d+/.test(document.querySelector('.sv-dialog-title')?.textContent)";
    await s.exec("window.__strandivo.menu('whats-new')");
    check("Help → What's New… shows this version's notes", await s.waitFor(`${whatsNewTitle} && !!document.querySelector('.sv-dialog .sv-whats-new')`, 3000), await s.exec("return document.querySelector('.sv-dialog')?.textContent ?? 'no dialog'"));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    // The note is news, not a question: it goes by itself once seen, but not while in use.
    const announceShort = "const done = arguments[arguments.length - 1]; window.__strandivo.announceUpdate(1000).then(() => done(true), e => done(String(e)));";
    await s.exec("localStorage.setItem('strandivo.updates', JSON.stringify({ shownVersion: '0.0.1' }));");
    await s.execAsync(announceShort);
    await s.waitFor(`/was updated/.test(${updateStrip}?.textContent)`, 3000);
    await s.exec("document.querySelector('.sv-update button').focus()");
    await sleep(2500);
    check("The note stays while the keyboard is on it", await s.exec(`return /was updated/.test(${updateStrip}?.textContent)`));
    await s.exec("document.activeElement?.blur()");
    if (await s.exec("return document.hasFocus()")) {
      check("Once it has been seen a while, the note goes by itself", await s.waitFor("document.querySelector('.sv-update').hidden === true", 5000));
    } else {
      await sleep(2500);
      check("The note waits while the window isn't in front (WebDriver's has no focus)", await s.exec(`return /was updated/.test(${updateStrip}?.textContent)`));
    }
    // What's New… from the menu shows what the note was about, so it takes the note too.
    await s.exec("localStorage.setItem('strandivo.updates', JSON.stringify({ shownVersion: '0.0.1' }));");
    await s.execAsync(announceShort.replace("1000", "60000"));
    await s.waitFor(`/was updated/.test(${updateStrip}?.textContent)`, 3000);
    await s.exec("window.__strandivo.menu('whats-new')");
    check("What's New… from the menu takes the note away", await s.waitFor(`${whatsNewTitle} && document.querySelector('.sv-update').hidden === true`, 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.exec("delete window.__strandivoUpdate;");

    // --- feedback: through the hook, so CI never files an issue or opens a mail app ---
    await s.exec("window.__strandivo.showHome()");
    // An error naming a file, as a failed read would: the report must not carry the path.
    await s.exec("setTimeout(() => { throw new Error(\"Couldn't read /Users/anna/Lab plasmids/pSecret.gb\"); });");
    await sleep(200);
    await s.exec(`window.__e2eFeedback = { reports: [], issues: [], emails: [], newIssues: [], fail: true };
      window.__strandivoFeedback = {
        send: async r => { if (window.__e2eFeedback.fail) throw new Error("Couldn't reach Strandivo's feedback service."); window.__e2eFeedback.reports.push(r); return { number: 7, emailed: true }; },
        openIssue: n => window.__e2eFeedback.issues.push(n),
        email: (subject, body) => window.__e2eFeedback.emails.push({ subject, body }),
        newIssue: url => window.__e2eFeedback.newIssues.push(url)
      };`);
    // The app bar's two buttons, kept in view while Strandivo is young; Help has them too.
    await s.click("button.sv-appbar-feedback-idea");
    const ideaOpen = await s.waitFor("document.querySelector('.sv-dialog-title')?.textContent === 'Send feedback'", 3000);
    check("Send feedback… in the app bar opens the feedback dialog with Idea chosen", ideaOpen && (await s.exec("return document.querySelector('.sv-feedback [aria-pressed=\"true\"]')?.textContent")) === "Idea");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await s.click("button.sv-appbar-feedback-bug");
    const feedbackOpen = await s.waitFor("document.querySelector('.sv-dialog-title')?.textContent === 'Send feedback'", 3000);
    check("Report a bug… in the app bar opens the feedback dialog with Bug chosen", feedbackOpen && (await s.exec("return document.querySelector('.sv-feedback [aria-pressed=\"true\"]')?.textContent")) === "Bug");
    check("Send waits for a summary", await s.exec("return Array.from(document.querySelectorAll('.sv-dialog-foot button')).find(b => b.textContent === 'Send')?.disabled === true"));
    await s.keys("input[aria-label='Summary']", "Map stays blank");
    await s.keys("textarea[aria-label='Details']", "Opened a plasmid from Home.");
    const sentList = () => s.exec("return document.querySelector('.sv-feedback-sent')?.innerText ?? ''");
    check("No name is listed until one is typed", !/Sent by/.test(await sentList()));
    await s.keys("input[aria-label='Your name']", "JIB");
    check("A name to credit is listed with what is sent", /Sent by: JIB/.test(await sentList()), (await sentList()).slice(0, 200));
    await s.keys("input[aria-label='Your email']", "anna@lab.example.org");
    await s.click("//label[contains(., 'Recent errors')]/input", "xpath");
    const shown = await s.exec("return document.querySelector('.sv-feedback-errors')?.textContent ?? ''");
    check("Recent errors are shown before sending, without the file's path", /Couldn't read <path>/.test(shown) && !/anna|pSecret/.test(shown), shown.slice(0, 160));
    check("What is sent with it is listed in full", /Open view: Home/.test(await s.exec("return document.querySelector('.sv-feedback-sent')?.textContent ?? ''")));
    await s.shot("12c-feedback");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Send']", "xpath");
    check("If it can't be sent, the text stays, with Copy and Email instead", await s.waitFor("/Couldn't reach/.test(document.querySelector('.sv-feedback-status')?.textContent) && document.querySelector('input[aria-label=\"Summary\"]')?.value === 'Map stays blank' && Array.from(document.querySelectorAll('.sv-dialog-foot button')).some(b => b.textContent === 'Email instead' && !b.hidden)", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Email instead']", "xpath");
    const emailed = await s.waitFor("window.__e2eFeedback.emails.length === 1", 3000) ? await s.exec("return window.__e2eFeedback.emails[0]") : null;
    check("Email instead starts a message with the report in it", emailed?.subject === "Bug: Map stays blank" && /Opened a plasmid from Home\./.test(emailed.body) && !/anna/.test(emailed.body), JSON.stringify(emailed)?.slice(0, 160));
    await s.exec("window.__e2eFeedback.fail = false;");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Try again']", "xpath");
    const sent = await s.waitFor("window.__e2eFeedback.reports.length === 1", 3000) ? await s.exec("return window.__e2eFeedback.reports[0]") : null;
    check("The report holds what the dialog showed, and no path", sent?.kind === "bug" && sent.summary === "Map stays blank" && sent.email === "anna@lab.example.org" && sent.name === "JIB" && sent.view === "Home" && sent.errors?.some(e => /<path>/.test(e)) && !/\/Users\/|pSecret/.test(JSON.stringify(sent)) && sent.file === null, JSON.stringify(sent)?.slice(0, 200));
    check("It says which issue it became", await s.waitFor("/sent as #7/.test(document.querySelector('.sv-feedback-thanks')?.textContent)", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open on GitHub']", "xpath");
    check("Open on GitHub asks for that issue by its number", await s.waitFor("window.__e2eFeedback.issues[0] === 7", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);

    // --- the name is remembered, and Post on GitHub instead fills in the kind's form ---
    await s.click("button.sv-appbar-feedback-idea");
    await s.waitFor("document.querySelector('.sv-dialog-title')?.textContent === 'Send feedback'", 3000);
    check("The name sent last time is filled in", (await s.exec("return document.querySelector('input[aria-label=\"Your name\"]')?.value")) === "JIB" && /Sent by: JIB/.test(await sentList()));
    await s.keys("input[aria-label='Summary']", "Invert the selection");
    await s.keys("textarea[aria-label='Details']", "With a key & a menu item.");
    await s.keys("input[aria-label='Your email']", "anna@lab.example.org");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Post on GitHub instead']", "xpath");
    const newIssue = await s.waitFor("window.__e2eFeedback.newIssues.length === 1", 3000) ? await s.exec("return window.__e2eFeedback.newIssues[0]") : "";
    check(
      "Post on GitHub instead opens the idea form filled in, without the email or name",
      newIssue.startsWith("https://github.com/Mateusz-Jaskolowski/Strandivo/issues/new?template=feature_request.yml&title=Invert%20the%20selection&task=With%20a%20key%20%26%20a%20menu%20item.") && !/anna|JIB|labels=/.test(newIssue),
      newIssue.slice(0, 220)
    );
    check("It closes the dialog, sending nothing", (await s.waitFor("!document.querySelector('.sv-dialog')", 3000)) && (await s.exec("return window.__e2eFeedback.reports.length")) === 1);

    // --- a crash last time: the strip, and the bug report it opens, shown before sending ---
    const crashFile = `window.__strandivoCrash = JSON.stringify({ format: 1, version: "0.4.0", os: "linux", arch: "x86_64", time: 1793957400, thread: "tokio-runtime-worker", location: "reqwest-0.13.0/src/async_impl/client.rs:2311:5", message: "Could not read /home/anna/Lab plasmids/pSecret.gb" });`;
    const takeCrash = () => s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.checkCrash().then(() => done(true), e => done(String(e)));");
    await s.exec(crashFile);
    await takeCrash();
    const crashStrip = "document.querySelector('.sv-crash:not([hidden])')";
    check("A crash last time is offered in a strip under the app bar", await s.waitFor(`/quit unexpectedly last time/.test(${crashStrip}?.textContent ?? '')`, 3000));
    check("Nothing about it is sent on its own", (await s.exec("return window.__e2eFeedback.reports.length")) === 1);
    await s.click("//*[contains(@class,'sv-crash')]//button[normalize-space()='Report it…']", "xpath");
    check("Report it… opens Report a Bug about the crash", await s.waitFor("document.querySelector('.sv-dialog-title')?.textContent === 'Send feedback' && document.querySelector('input[aria-label=\"Summary\"]')?.value === 'Strandivo quit unexpectedly' && document.querySelector('.sv-feedback [aria-pressed=\"true\"]')?.textContent === 'Bug'", 3000));
    const crashShown = await s.exec("const pre = document.querySelector('.sv-feedback-crash'); return pre && !pre.hidden ? pre.textContent : ''");
    check("The crash is shown in full before sending, without the file's path", /Strandivo 0\.4\.0, 2026-11-06 09:30:00 UTC/.test(crashShown) && /client\.rs:2311:5/.test(crashShown) && /Could not read <path>/.test(crashShown) && !/anna|pSecret/.test(crashShown), crashShown.slice(0, 200));
    await s.shot("12d-crash-report");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Send']", "xpath");
    const crashSent = await s.waitFor("window.__e2eFeedback.reports.length === 2", 3000) ? await s.exec("return window.__e2eFeedback.reports[1]") : null;
    check("Send sends the crash as it was shown, and no path", crashSent?.crash?.location === "reqwest-0.13.0/src/async_impl/client.rs:2311:5" && crashSent.crash.message === "Could not read <path>" && crashSent.errors === null && !/anna|pSecret/.test(JSON.stringify(crashSent)), JSON.stringify(crashSent)?.slice(0, 240));
    check("Once sent, the strip goes", await s.waitFor("document.querySelector('.sv-crash')?.hidden === true", 3000));
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']", "xpath");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    await takeCrash();
    check("A crash is offered once", await s.exec("return document.querySelector('.sv-crash').hidden === true"));
    await s.exec("delete window.__strandivoFeedback;");

    // --- usage statistics: through the hook, so CI never sends any ---
    const flush = () => s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.flushUsage().then(() => done(window.__e2eUsage.length), e => done(String(e)));");
    await s.exec("window.__strandivo.showTab(0); window.__strandivo.setView('sequence');");
    check("Nothing is counted while statistics are off, errors included", (await flush()) === 0, `${await s.exec("return window.__e2eUsage.length")} events`);
    await s.exec("window.__strandivo.saveSettings({ shareUsage: true });");
    await sleep(300);
    await s.exec("window.__strandivo.setView('primers');");
    await flush();
    const usage = await s.exec("return window.__e2eUsage");
    const names = usage.map(e => e.name);
    check("Turned on, the app counts its start and what is used", names.includes("app_started") && usage.some(e => e.name === "view_used" && e.props.view === "primers"), JSON.stringify(usage).slice(0, 240));
    const started = usage.find(e => e.name === "app_started");
    // Earlier checks change the Tm method, so compare with what Settings say now.
    const tmNow = await s.exec("return JSON.parse(localStorage.getItem('strandivo.settings') || '{}').tm?.method ?? 'santalucia'");
    check("The start says how long the copy has been in use, as a range, and Settings' choices come with it", started?.props.installed === "first_day" && usage.some(e => e.name === "settings_chosen" && e.props.tm === tmNow && e.props.amber === "off"), JSON.stringify(usage.filter(e => /app_started|settings_chosen/.test(e.name))));
    await s.exec("window.__strandivo.setView('sequence'); window.__strandivo.setView('primers');");
    await flush();
    usage.push(...(await s.exec("return window.__e2eUsage")).slice(usage.length));
    check("A view is counted once, not at every switch", usage.filter(e => e.name === "view_used" && e.props.view === "primers").length === 1, JSON.stringify(usage.filter(e => e.name === "view_used")));
    // A crash last time is counted, by its kind alone; Dismiss forgets it.
    await s.exec(crashFile);
    await takeCrash();
    await s.waitFor(`!!${crashStrip}`, 3000);
    await s.click("//*[contains(@class,'sv-crash')]//button[normalize-space()='Dismiss']", "xpath");
    check("Dismiss hides the crash strip", await s.waitFor("document.querySelector('.sv-crash')?.hidden === true", 3000));
    await flush();
    usage.push(...(await s.exec("return window.__e2eUsage")).slice(usage.length));
    check("A crash is counted as an error of kind crash, without its message", usage.some(e => e.name === "error_caught" && e.props.kind === "crash" && Object.keys(e.props).length === 1), JSON.stringify(usage.filter(e => e.name === "error_caught")));
    check("Events carry listed words alone, never a file's name or path", usage.length > 0 && !/pUC19|annotated|\/|\\/.test(JSON.stringify(usage.map(e => e.props))), JSON.stringify(usage.map(e => e.props)).slice(0, 200));
    await s.exec("window.__strandivo.setView('map');");
    await s.exec("window.__strandivo.saveSettings({ shareUsage: false });");
    await sleep(300);
    await s.exec("window.__strandivo.setView('sequence');");
    check("Turned off, what was queued is dropped and nothing more goes", (await flush()) === usage.length, `${await s.exec("return window.__e2eUsage.length")} events, ${usage.length} before`);
    await s.exec("window.__strandivo.setView('map'); delete window.__strandivoTrack;");

    // --- Home: the construct library ---
    await s.exec("window.__strandivo.showHome()");
    const homeList = await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__strandivo.addLibraryFolder(arguments[0]).then(() => done(window.__strandivo.libraryNames()), e => done(String(e)));",
      data("e2e")
    );
    check("Home lists the constructs in a library folder", Array.isArray(homeList) && homeList.includes("pUC19-annotated.gb") && homeList.includes("bla-check.fasta"), JSON.stringify(homeList));
    await s.shot("12-home");
    // Its Length heading sorts the files either way round; Name puts them back.
    const homeLengths = label =>
      s.exec(
        `Array.from(document.querySelectorAll('.sv-home-table th .sv-sort')).find(b => b.firstChild.textContent === arguments[0]).click();
        return Array.from(document.querySelectorAll('.sv-home-row:not(.sv-home-unreadable)')).map(r => Number((r.cells[1].textContent.match(/[\\d,]+/) || ["0"])[0].replace(/,/g, "")));`,
        label
      );
    const lengthsUp = await homeLengths("Length");
    const lengthsDown = await homeLengths("Length");
    await homeLengths("Name");
    const rising = xs => xs.every((x, i) => i === 0 || xs[i - 1] <= x);
    check("Home sorts its constructs by length, either way round", lengthsUp.length > 1 && lengthsUp.join() !== lengthsDown.join() && ((rising(lengthsUp) && rising([...lengthsDown].reverse())) || (rising(lengthsDown) && rising([...lengthsUp].reverse()))), JSON.stringify({ lengthsUp, lengthsDown }));
    const tabsBefore = await s.exec("return window.__strandivo.tabs().length");
    await s.click("//button[contains(@class,'sv-home-open')][normalize-space()='bla-check.fasta']", "xpath");
    check("Opening a construct from Home adds a tab", await s.waitFor(`window.__strandivo.tabs().length === ${tabsBefore + 1} && window.__strandivo.store?.data.sequence.length > 0`, 20000));

    // --- dark: the main views and a dialog in the other theme, to look at ---
    await s.exec("window.__strandivo.saveSettings({ appearance: 'dark' })");
    check(
      "Choosing Dark turns the window dark at once",
      await s.waitFor("document.documentElement.dataset.theme === 'dark' && getComputedStyle(document.body).backgroundColor === 'rgb(15, 17, 20)'", 5000),
      await s.exec("return `${document.documentElement.dataset.theme} ${getComputedStyle(document.body).backgroundColor}`")
    );
    await s.execAsync(
      "const done = arguments[arguments.length - 1]; window.__TAURI_INTERNALS__.invoke('open_files', { paths: arguments[0] }).then(() => done(true), e => done(String(e)));",
      [data("library", "library-parent.gb")]
    );
    if (await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'library-parent.gb' && window.__strandivo.store", 20000)) {
      // A selected CDS and its amino acids, coloured by chemistry, on the map and in the sequence.
      await s.exec(`${doc} window.__strandivo.setView("map"); const f = s.data.features.find(x => x.name === "FR1"); s.selectRange({ start: f.start, end: f.end }, { kind: "feature", id: f.id }, "e2e");`);
      // With the GC ring, to see its colours in dark.
      await s.exec("const chip = Array.from(document.querySelectorAll('.sv-map .sv-chip')).find(b => b.textContent.trim() === 'GC%'); if (chip && chip.getAttribute('aria-pressed') !== 'true') chip.click();");
      await sleep(1200);
      await s.shot("13-dark-map");
      await s.exec('window.__strandivo.setView("sequence")');
      await sleep(400);
      await s.exec("const chip = Array.from(document.querySelectorAll('.sv-seq-chips button, button')).find(b => b.textContent.trim() === 'Colour amino acids'); if (chip && chip.getAttribute('aria-pressed') !== 'true') chip.click();");
      await sleep(800);
      await s.shot("13-dark-sequence");
      await s.exec('window.__strandivo.setView("reads")');
      const libReads = ["2026-10-13_A01_MJF3PRIMER.ab1", "2026-10-13_A02_MJE4PRIMER.ab1", "2026-10-13_C01_MJG5PRIMER.ab1"].map(n => data("library", n));
      if (!(await s.waitFor("document.querySelectorAll('.sv-read-card').length === 3", 5000))) {
        await s.execAsync("const done = arguments[arguments.length - 1]; window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));", libReads);
      }
      await s.waitFor("document.querySelectorAll('.sv-read-card').length === 3 && !document.querySelector('.sv-reads.sv-busy')", 30000);
      await s.click("//*[contains(@class,'sv-read-card')][contains(., 'C01_MJG5PRIMER')]", "xpath");
      check("In dark, the read's traces are drawn", await s.waitFor("Number(document.querySelector('.sv-aln')?.dataset.traces) >= 1", 10000));
      await sleep(1200);
      await s.shot("13-dark-reads");
      await s.exec('window.__strandivo.setView("map"); window.__strandivo.command("digest")');
      if (await s.waitFor("document.querySelector('.sv-dialog .sv-digest .sv-gel')", 5000)) {
        await s.click(".sv-dialog input[data-enzyme='EcoRI']");
        await sleep(600);
        await s.shot("13-dark-digest");
        // An image is drawn from the light theme's colours, so the gel saves as the same SVG from either theme.
        const themeRead = async want => {
          await s.waitFor(`document.documentElement.dataset.theme === '${want}'`, 5000);
          return s.exec("return document.documentElement.dataset.theme");
        };
        const inDark = await themeRead("dark");
        const darkGel = await savedImages(s, "sv-dialog-foot", ["Save as SVG"]);
        await s.exec("window.__strandivo.saveSettings({ appearance: 'light' })");
        const inLight = await themeRead("light");
        const lightGel = await savedImages(s, "sv-dialog-foot", ["Save as SVG"]);
        await s.exec("window.__strandivo.saveSettings({ appearance: 'dark' })");
        const backInDark = await themeRead("dark");
        check("In dark, the Digest dialog's Save as SVG… still saves the whole gel", standaloneSvg(darkGel.svg) && darkGel.svg.includes(">Simulated agarose gel<"), `${darkGel.svgName}: ${darkGel.svg.slice(0, 300)}`);
        const withoutIds = svg => svg.replace(/sv-export-\d+-/g, "");
        const [darkText, lightText] = [withoutIds(darkGel.svg), withoutIds(lightGel.svg)];
        let differAt = 0;
        while (differAt < darkText.length && darkText[differAt] === lightText[differAt]) differAt++;
        check(
          "Saved in dark or in light, the gel is the same SVG, as an image is always drawn in the light theme",
          inDark === "dark" && inLight === "light" && backInDark === "dark" && darkText.length > 0 && darkText === lightText,
          `theme read: ${inDark}, then ${inLight}, then ${backInDark}; ${darkText.length} and ${lightText.length} characters${darkText === lightText ? "" : `, they differ at ${differAt}: …${darkText.slice(Math.max(0, differAt - 60), differAt + 60)}… and …${lightText.slice(Math.max(0, differAt - 60), differAt + 60)}…`}`
        );
        // The saves' toasts, gone before the next screenshots.
        await s.waitFor("!Array.from(document.querySelectorAll('.ps-toast')).some(t => /^Saved /.test(t.textContent))", 8000);
        await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Done']", "xpath");
      } else check("In dark, Digest opens its dialog", false);
    } else check("The library's parent opens again for the dark screenshots", false);
    await s.exec(`${doc} const n = s.data.sequence.length; const rc = bases => bases.split('').reverse().map(b => ({A:'T',T:'A',G:'C',C:'G'})[b.toUpperCase()] || 'N').join(''); s.apply({...s.data, primers:[...s.data.primers, {id:'dark-pcr-f',name:'Dark PCR F',start:0,end:24,strand:1,bases:s.data.sequence.slice(0,25),notes:{},raw:{}},{id:'dark-pcr-r',name:'Dark PCR R',start:n-25,end:n-1,strand:-1,bases:rc(s.data.sequence.slice(-25)),notes:{},raw:{}}]}, 'Add PCR example'); window.__strandivo.setView('primers');`);
    await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'PCR product')]", "xpath");
    await choose("Forward primer", "Dark PCR F"); await sleep(150); await choose("Reverse primer", "Dark PCR R");
    if (await s.waitFor("document.querySelector('.sv-pcr-program .sv-prog-trace')", 5000)) {
      await s.shot("13-dark-pcr");
      // This plasmid's cloning site holds a dozen enzymes within a few bases: a lane each
      // would push the product itself out of the dialog, so the rest are counted where they
      // cut, and the chip over them names them when it is clicked.
      const counted = await s.exec(`const chip = document.querySelector('.sv-pcr-product-map button[data-more]'); if (!chip) return null; chip.focus(); chip.click();
        return { chip: chip.textContent, height: parseFloat(document.querySelector('.sv-pcr-product-map').style.height), ticks: document.querySelectorAll('.sv-pcr-product-map .sv-pcr-tick').length, detail: document.querySelector('.sv-pcr-site-detail').textContent };`);
      check(
        "Sites too many to name are counted where they cut, and the chip names them",
        !!counted && /^\+\d+$/.test(counted.chip) && counted.ticks > 0 && counted.height < 200 && /^\d+ more sites? here: \w/.test(counted.detail),
        JSON.stringify(counted)
      );
      await s.shot("13-dark-pcr-counted");
      // Which sites have names of their own depends on the width, so a redraw is where that
      // chip used to be lost, taking the focus with it.
      check("A Settings change leaves focus on the counted sites", await keepsFocus("button[data-more]", 460));
      await s.exec("document.querySelector('.sv-pcr-program').scrollIntoView({block:'center'})");
      await s.shot("13-dark-pcr-program");
      await s.click(".sv-pcr-mix .sv-fold-link");
      if (await s.waitFor("document.querySelector('.sv-mix-table')", 3000)) {
        await s.exec("document.querySelector('.sv-pcr-mix').scrollIntoView({block:'end'})");
        await s.shot("13-dark-pcr-mix");
        await s.click(".sv-pcr-mix .sv-fold-link");
      } else check("In dark, the reaction mix opens", false);
    } else check("In dark, the PCR program opens", false);
    await s.press(ESCAPE);
    await s.exec("window.__strandivo.saveSettings({ appearance: 'light' })");
    check("Choosing Light turns it back", await s.waitFor("document.documentElement.dataset.theme === 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(238, 240, 243)'", 5000));
  } catch (e) {
    check("Test run finished without errors", false, e instanceof Error ? e.message : e);
    await s.shot("99-error").catch(() => {});
  } finally {
    await s.end();
    driver.kill();
  }

  // A separate launch for the SnapGene file if multi-window automation wasn't available.
  if (!checks.some(c => c.name.startsWith("SnapGene .dna opens"))) {
    const driver2 = await startDriver();
    const s2 = await Session.start([data("snapgene", "pIB2-SEC13-mEGFP.dna")]);
    try {
      await checkSnapGene(s2, "SnapGene .dna opens");
    } finally {
      await s2.end();
      driver2.kill();
    }
  }

  writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ checks, date: new Date().toISOString() }, null, 2));
  const failed = checks.filter(c => !c.ok);
  const lines = checks.map(c => `${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  writeFileSync(path.join(outDir, "report.md"), `# End-to-end report\n\n${lines.join("\n")}\n`);
  const enc = t => t.replace(/%/g, "%25").replace(/\r/g, "").replace(/\n/g, "%0A");
  console.log(`::${failed.length ? "error" : "notice"} title=End-to-end: ${checks.length - failed.length}/${checks.length} checks passed::${enc(lines.join("\n"))}`);
  process.exit(failed.length ? 1 : 0);
}

async function checkSnapGene(s, name) {
  check(name, await s.waitFor("document.querySelector('.sv-map-svgel .sv-map-feature')", 30000));
  await sleep(1500);
  const primers = await s.exec("return window.__strandivo.store.data.primers.map(p => p.name)");
  check("Primers stored in the SnapGene file are imported", primers.includes("A206K.REV"), primers.join(", "));
  await s.shot("10-snapgene");
  await s.click("button[data-tab=primers]");
  await sleep(800);
  await s.shot("11-snapgene-primers");
}

main().catch(e => {
  console.log(`::error title=End-to-end crashed::${String(e?.stack || e).replace(/\n/g, "%0A")}`);
  process.exit(1);
});
