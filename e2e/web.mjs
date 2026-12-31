// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// End-to-end check of the browser version in Chrome: that alignment and detection work
// through the core compiled to WebAssembly, in its worker, with no test hooks standing in;
// opening, saving and dropping files, with and without the browser's file pickers; and
// Home's folders, remembered reads and read checks, which last between visits only where
// the browser gives handles.
//
// Serves dist-web (`npm run build:web`) and testdata/ (under /testdata/) with Node's
// http, with the headers Cloudflare Pages sends (dist-web/_headers, from public-web/), and
// drives headless Chrome through ChromeDriver over plain WebDriver, as e2e/run.mjs drives
// the desktop app. Anything the Content Security Policy blocks fails the run, so a change
// that would break in the deployed page breaks here first. Screenshots and a report go to
// the output folder.
//
//   node e2e/web.mjs [output folder]     (default e2e-out/web)
//   node e2e/web.mjs --serve [port]      (only serves it, to try by hand; default 4173)
//
// ChromeDriver is found through CHROMEWEBDRIVER, which GitHub's runners set, or on the PATH.

import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkMapRegionDisplay } from "./mapRegions.mjs";
import { checkMapImage, standaloneSvg } from "./mapImage.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const dist = path.join(root, "dist-web");
const testdata = path.join(root, "testdata");
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json"
};

/**
 * `_headers` as Cloudflare Pages reads it: a path (`*` for anything) on a line of its own,
 * then its headers, indented. Read when the server starts, so it is the build's own.
 */
function readHeaders() {
  const file = path.join(dist, "_headers");
  const rules = [];
  if (!existsSync(file)) return rules;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      rules.push({ path: new RegExp(`^${pattern}$`), headers: {} });
    } else if (rules.length) {
      const i = line.indexOf(":");
      rules.at(-1).headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  return rules;
}

/** What the page's Content Security Policy blocked, as Chrome reported it to the server. */
const violations = [];
const REPORTS = "/__csp-report";

/** The web build at /, test files at /testdata/; anything else is a 404. */
function serve(port) {
  const rules = readHeaders();
  const headersFor = pathname => {
    const out = {};
    for (const r of rules) if (r.path.test(pathname)) Object.assign(out, r.headers);
    // Chrome posts what the policy blocks here; the policy itself is the deployed one.
    if (out["content-security-policy"]) out["content-security-policy"] += `; report-uri ${REPORTS}`;
    return out;
  };
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    if (req.method === "POST" && pathname === REPORTS) {
      let body = "";
      req.on("data", chunk => (body += chunk));
      req.on("end", () => {
        try {
          const r = JSON.parse(body)["csp-report"];
          violations.push(`${r["effective-directive"] ?? r["violated-directive"]} blocked ${r["blocked-uri"] || "inline code"}${r["source-file"] ? ` in ${r["source-file"]}` : ""}`);
        } catch {
          violations.push(body.slice(0, 200));
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }
    const [base, rel] = pathname.startsWith("/testdata/") ? [testdata, pathname.slice(10)] : [dist, pathname === "/" ? "index.html" : pathname.slice(1)];
    const file = path.resolve(base, rel);
    if (!file.startsWith(base + path.sep) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { ...headersFor(pathname), "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

// ---------- WebDriver ----------

const DRIVER = "http://127.0.0.1:9515";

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
  const bin = process.env.CHROMEWEBDRIVER ? path.join(process.env.CHROMEWEBDRIVER, "chromedriver") : "chromedriver";
  const driver = spawn(bin, ["--port=9515"], { stdio: ["ignore", "inherit", "inherit"] });
  driver.on("error", e => console.error(`ChromeDriver didn't start: ${e.message}`));
  for (let i = 0; i < 60; i++) {
    try {
      if ((await (await fetch(DRIVER + "/status")).json()).value?.ready) return driver;
    } catch {
      /* not listening yet */
    }
    await sleep(250);
  }
  throw new Error("ChromeDriver did not start");
}

class Session {
  constructor(id, outDir) {
    this.id = id;
    this.outDir = outDir;
  }
  static async start(outDir) {
    const v = await wd("POST", "/session", {
      capabilities: {
        alwaysMatch: {
          browserName: "chrome",
          "goog:chromeOptions": { args: ["--headless=new", "--window-size=1400,900", "--no-sandbox", "--disable-dev-shm-usage"] }
        }
      }
    });
    return new Session(v.sessionId, outDir);
  }
  go(url) {
    return wd("POST", `/session/${this.id}/url`, { url });
  }
  exec(script, ...args) {
    return wd("POST", `/session/${this.id}/execute/sync`, { script, args });
  }
  /** Runs `script`, which ends by calling `done(value)`, and returns the value. */
  execAsync(script, ...args) {
    return wd("POST", `/session/${this.id}/execute/async`, { script: `const done = arguments[arguments.length - 1]; ${script}`, args });
  }
  async waitFor(expr, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        if (await this.exec(`return !!(${expr});`)) return true;
      } catch {
        /* page still loading */
      }
      await sleep(250);
    }
    return false;
  }
  /** Clicks an element once it is in the page, as panels load their code when first opened. */
  /** Clicks what `xpath` finds, finding it again if the page replaced it in between (Home redraws its list as it loads). */
  async click(xpath, timeout = 5000) {
    const end = Date.now() + timeout;
    for (;;) {
      try {
        const v = await wd("POST", `/session/${this.id}/element`, { using: "xpath", value: xpath });
        await wd("POST", `/session/${this.id}/element/${Object.values(v)[0]}/click`, {});
        return;
      } catch (e) {
        if (Date.now() > end || !/no such element|stale element reference/.test(String(e.message))) throw e;
        await sleep(100);
      }
    }
  }
  /** Runs pointer actions; `release` then lets go of anything pressed, as a later call can't. */
  async pointer(actions, { release = false } = {}) {
    await wd("POST", `/session/${this.id}/actions`, { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
    if (release) await wd("DELETE", `/session/${this.id}/actions`).catch(() => {});
  }
  /** Types into an element; for a file input, the text is a file's path. */
  async keys(css, text) {
    const v = await wd("POST", `/session/${this.id}/element`, { using: "css selector", value: css });
    await wd("POST", `/session/${this.id}/element/${Object.values(v)[0]}/value`, { text });
  }
  /** Real key presses, with `mods` (WebDriver key codes) held down. */
  async press(text, mods = []) {
    const down = mods.map(value => ({ type: "keyDown", value }));
    const up = [...mods].reverse().map(value => ({ type: "keyUp", value }));
    const keys = Array.from(text).flatMap(value => [{ type: "keyDown", value }, { type: "keyUp", value }]);
    await wd("POST", `/session/${this.id}/actions`, { actions: [{ type: "key", id: "keyboard", actions: [...down, ...keys, ...up] }] });
    await wd("DELETE", `/session/${this.id}/actions`).catch(() => {});
  }
  async shot(name) {
    const b64 = await wd("GET", `/session/${this.id}/screenshot`);
    writeFileSync(path.join(this.outDir, `${name}.png`), Buffer.from(b64, "base64"));
  }
  /** Prints the page as Chrome would to PDF, on paper `width` × `height` cm, and gives its number of pages. */
  async printedPages(width, height) {
    const b64 = await wd("POST", `/session/${this.id}/print`, { page: { width, height }, background: true, shrinkToFit: false });
    const counts = [...Buffer.from(b64, "base64").toString("latin1").matchAll(/\/Count (\d+)/g)].map(m => Number(m[1]));
    return counts.length ? Math.max(...counts) : 0;
  }
  window() {
    return wd("GET", `/session/${this.id}/window`);
  }
  async newTab() {
    const { handle } = await wd("POST", `/session/${this.id}/window/new`, { type: "tab" });
    await wd("POST", `/session/${this.id}/window`, { handle });
    return handle;
  }
  async closeTab(back) {
    await wd("DELETE", `/session/${this.id}/window`);
    await wd("POST", `/session/${this.id}/window`, { handle: back });
  }
  end() {
    return wd("DELETE", `/session/${this.id}`).catch(() => {});
  }
}

/**
 * Run in the page on a saved PNG's bytes: the resolution its pHYs chunk gives (dots per inch)
 * and, from its decoded pixels, the corner's alpha, whether the last column and the last row
 * are opaque, and how many pixels are neither clear nor the white paper. Decoded as the page's
 * own code can, with no <img> or blob: URL (the Content Security Policy loads no image that
 * isn't the app's); only this summary goes back over WebDriver. e2e/run.mjs has the same text.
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

// ---------- the checks ----------

/**
 * Clicks Save as SVG… and Save as PNG… inside `scope` (a class), each answered by a file of
 * the page's private file system named `name`, and gives back what was written: the SVG's
 * text, and the PNG's size in pixels and whether it says its resolution.
 * The PNG is decoded in the page too, for the rest of its summary (`PNG_PIXELS`).
 */
async function savedImages(s, scope, name, kinds = ["svg", "png"]) {
  const out = {};
  for (const kind of kinds) {
    const filename = `${name}.${kind}`;
    const result = await s.execAsync(`
      (async () => {
        const root = await navigator.storage.getDirectory();
        const filename = arguments[0];
        window.showSaveFilePicker = async () => root.getFileHandle(filename, { create: true });
        const button = Array.from(document.querySelectorAll('.${scope} button')).find(b => b.textContent.includes('Save as ${kind.toUpperCase()}'));
        const messages = () => Array.from(document.querySelectorAll('.ps-toast'));
        const previous = new Set(messages());
        button.click();
        // The picker may still be creating the file. Read it only after the app has
        // closed the writer and announced this particular save.
        for (let i = 0; i < 50; i++) {
          await new Promise(r => setTimeout(r, 100));
          const fresh = messages().filter(t => !previous.has(t));
          const error = fresh.find(t => t.classList.contains('ps-toast-error'));
          if (error) throw new Error(error.textContent);
          if (!fresh.some(t => t.textContent === 'Saved ' + filename)) continue;
          const file = await (await root.getFileHandle(filename)).getFile();
          if (!file.size) throw new Error('Saved file is empty');
          if ('${kind}' === 'svg') return file.text();
          const bytes = new Uint8Array(await file.arrayBuffer());
          const v = new DataView(bytes.buffer);
          return { png: String.fromCharCode(...bytes.subarray(1, 4)) === 'PNG', width: v.getUint32(16), height: v.getUint32(20), dpi: String.fromCharCode(...bytes.subarray(0, 100)).includes('pHYs'), ...(await (${PNG_PIXELS})(bytes).catch(e => ({ error: String(e) }))) };
        }
        throw new Error('Timed out waiting for the save to finish');
      })().then(value => done({ value }), e => done({ error: String(e) }));`, filename);
    if (result.error) throw new Error(`Saving ${filename}: ${result.error}`);
    out[kind] = result.value;
  }
  return out;
}

async function main(outDir) {
  mkdirSync(outDir, { recursive: true });
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok: !!ok, detail: String(detail) });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  };
  const server = await serve(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const driver = await startDriver();
  let s = null;
  try {
    s = await Session.start(outDir);
    await s.go(`${base}/?open=/testdata/e2e/pUC19-annotated.gb`);
    check("The web build opens a file in a tab with its map", await s.waitFor("document.querySelector('.sv-map-svgel .sv-map-feature')", 30000));
    check("The browser tab has a loadable Strandivo icon", await s.execAsync(`
      const icon = document.querySelector('link[rel~="icon"]');
      if (!icon || new URL(icon.href).origin !== location.origin) return done(false);
      const image = new Image();
      image.src = icon.href;
      image.decode().then(() => done(image.naturalWidth === 32 && image.naturalHeight === 32), () => done(false));
    `));
    check(
      "Nothing stands in for the core: no shell and no test hooks",
      await s.exec("return !('__TAURI_INTERNALS__' in window) && !window.__strandivoAlign && !window.__strandivoDetect")
    );
    const policy = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
    check(
      "The page comes with the Content Security Policy it is deployed with",
      /script-src 'self' 'wasm-unsafe-eval';/.test(policy) && /connect-src 'self' https:\/\/rest\.uniprot\.org/.test(policy) && /frame-ancestors 'none'/.test(policy),
      policy.slice(0, 160)
    );
    // A first visit shows the welcome window over the file: nothing about updates, which a
    // browser doesn't install, and statistics on, with a way to turn them off.
    const welcomed = await s.waitFor("/Welcome to Strandivo/.test(document.querySelector('.sv-dialog-title')?.textContent)", 5000);
    const parts = welcomed ? await s.exec("return Array.from(document.querySelectorAll('.sv-welcome-part h3')).map(e => e.textContent)") : [];
    check("A first visit's welcome window asks nothing about updates", welcomed && !parts.includes("Updates") && parts.includes("Usage statistics"), parts.join(", "));
    const turnOff = "//*[contains(@class,'sv-welcome-part')]//button[normalize-space()='Turn off']";
    check("It says statistics are on in a browser, and offers to turn them off", welcomed && (await s.exec("return Array.from(document.querySelectorAll('.sv-welcome-part button')).some(b => b.textContent === 'Turn off')")));
    if (welcomed) {
      await s.click(turnOff);
      check("Turn off says nothing is sent", await s.waitFor("/Turned off: nothing is sent/.test(document.querySelector('.sv-welcome')?.textContent)", 2000));
      await s.shot("00-welcome");
      await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Start using Strandivo']");
      await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    }
    check("Closing the window keeps them off", await s.exec("return JSON.parse(localStorage.getItem('strandivo.settings') || '{}').shareUsage === false"));

    // --- personal enzymes: checklist, display filters and reaction pickers ---
    await s.click("//button[@aria-label='Enzyme library']");
    await s.click("//button[normalize-space()='My enzymes']");
    await s.waitFor("document.querySelector('[aria-label=\"Search My enzymes\"]')", 5000);
    check("The full enzyme catalogue renders only its visible rows", await s.exec("return document.querySelectorAll('[data-personal-enzyme]').length > 0 && document.querySelectorAll('[data-personal-enzyme]').length < 100;"));
    check("My enzymes opens on the common enzymes, under their heading, before the rest of the catalogue", await s.waitFor("document.querySelector('.sv-personal-enzyme-box-all .sv-personal-enzyme-group')?.firstChild?.textContent === 'Common enzymes' && document.querySelector('.sv-personal-enzyme-box-all [data-personal-enzyme]')?.dataset.personalEnzyme === 'AatII' && document.querySelector('.sv-personal-enzyme-box-selected')?.textContent.includes('No enzymes selected yet.')", 5000));
    for (const name of ["EcoRI", "Acc65I", "PvuII"]) {
      await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = arguments[0]; q.dispatchEvent(new Event('input'));", name);
      await s.click(`//*[contains(@class,'sv-personal-enzyme-box-all')]//input[@data-personal-enzyme='${name}']`);
      check(`The browser saves ${name} in My enzymes and lists it under My selected enzymes`, await s.waitFor(`document.querySelector('.sv-personal-enzyme-box-selected input[data-personal-enzyme="${name}"]')?.checked && document.querySelector('.sv-personal-enzyme-tools [role=status]')?.textContent === 'Saved'`, 5000));
    }
    await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = 'Pvu'; q.dispatchEvent(new Event('input'));");
    check("A search filters both boxes", await s.exec("return Array.from(document.querySelectorAll('.sv-personal-enzyme-box-selected [data-personal-enzyme]'), i => i.dataset.personalEnzyme).join() === 'PvuII' && document.querySelector('.sv-personal-enzyme-box-selected .sv-personal-enzyme-count')?.textContent === '1 of 3' && /^\\d+ of \\d+$/.test(document.querySelector('.sv-personal-enzyme-box-all .sv-personal-enzyme-count')?.textContent) && Array.from(document.querySelectorAll('.sv-personal-enzyme-box-all [data-personal-enzyme]')).every(i => i.dataset.personalEnzyme.toLowerCase().includes('pvu'));"));
    await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = ''; q.dispatchEvent(new Event('input'));");
    await s.click("//*[contains(@class,'sv-personal-enzyme-box-selected')]//input[@data-personal-enzyme='Acc65I']");
    check("Unticking in My selected enzymes takes the row out at once", await s.waitFor("!document.querySelector('.sv-personal-enzyme-box-selected [data-personal-enzyme=\"Acc65I\"]') && document.querySelector('.sv-personal-enzyme-tools [role=status]')?.textContent === 'Saved'", 5000));
    await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = 'Acc65I'; q.dispatchEvent(new Event('input'));");
    check("…and unticks it in All enzymes", await s.exec("return document.querySelector('.sv-personal-enzyme-box-all [data-personal-enzyme=\"Acc65I\"]')?.checked === false;"));
    await s.click("//*[contains(@class,'sv-personal-enzyme-box-all')]//input[@data-personal-enzyme='Acc65I']");
    check("Ticking it again in All enzymes brings it back", await s.waitFor("document.querySelector('.sv-personal-enzyme-box-all [data-personal-enzyme=\"Acc65I\"]')?.checked && !!document.querySelector('.sv-personal-enzyme-box-selected [data-personal-enzyme=\"Acc65I\"]') && document.querySelector('.sv-personal-enzyme-tools [role=status]')?.textContent === 'Saved'", 5000));
    await s.exec("const q = document.querySelector('[aria-label=\"Search My enzymes\"]'); q.value = ''; q.dispatchEvent(new Event('input'));");
    await s.click("//button[normalize-space()='All enzymes']");
    check("All enzymes folds from its title, and the choice is kept", await s.exec("return document.querySelector('.sv-personal-enzyme-box-all .sv-personal-enzyme-title')?.getAttribute('aria-expanded') === 'false' && document.querySelector('.sv-personal-enzyme-box-all .sv-personal-enzyme-table')?.hidden && JSON.parse(localStorage.getItem('strandivo.myEnzymesFolds') || '{}').all === true;"));
    await s.shot("00a-my-enzymes");
    await s.click("//button[normalize-space()='All enzymes']");
    await s.click("//button[@aria-label='Close' and contains(@class,'sv-panel-close')]");
    // The list is a row of buttons (Common, Lab, Mine); how often they cut is a select.
    const enzymeChoice = async (label, value) => s.exec("const el = document.querySelector('[aria-label=\"' + arguments[0] + '\"]'); if (el.tagName === 'SELECT') { el.value = arguments[1]; el.dispatchEvent(new Event('change', { bubbles: true })); } else el.querySelector('[data-value=\"' + arguments[1] + '\"]').click();", label, value);
    await enzymeChoice("Which map enzymes to show", "personal");
    await enzymeChoice("Map cut-site filter", "all");
    check("The personal map shows every chosen site and keeps Acc65I's name", await s.waitFor("document.querySelectorAll('.sv-map-svgel text[data-id^=\"EcoRI@\"]').length === 1 && document.querySelectorAll('.sv-map-svgel text[data-id^=\"Acc65I@\"]').length === 1 && document.querySelectorAll('.sv-map-svgel text[data-id^=\"PvuII@\"]').length === 2 && !document.querySelector('.sv-map-svgel text[data-id^=\"KpnI@\"]')", 5000));
    // Views and dialogs redraw on the next frame, so each choice is waited for, not read at once.
    check("The outline shares both enzyme choices", await s.waitFor("document.querySelector('[aria-label=\"Which enzymes to show\"] [aria-checked=\"true\"]')?.dataset.value === 'personal' && document.querySelector('[aria-label=\"Cut-site filter\"]')?.value === 'all'", 5000));
    await enzymeChoice("Map cut-site filter", "unique");
    check("Unique cutters hides PvuII without changing the personal source", await s.waitFor("!document.querySelector('.sv-map-svgel text[data-id^=\"PvuII@\"]') && document.querySelectorAll('.sv-enzyme-chip').length === 2", 5000));
    await s.exec("window.__strandivo.setView('sequence'); window.__strandivo.store.select({ range: { start: 390, end: 420 } }, 'test');");
    check("Sequence uses the same personal enzyme names and filter", await s.waitFor("document.querySelector('.sv-seq [data-kind=\"cutsite\"][data-id^=\"Acc65I@\"]') && !document.querySelector('.sv-seq [data-kind=\"cutsite\"][data-id^=\"KpnI@\"]')", 5000));
    await s.exec("window.__strandivo.setView('map'); window.__strandivo.command('digest');");
    await s.waitFor("document.querySelector('[aria-label=\"Digest enzyme list\"]')", 5000);
    check("Digest starts from My enzymes and offers a multi-cutter hidden on the map", await s.waitFor("document.querySelector('[aria-label=\"Digest enzyme list\"]')?.value === 'personal' && !!document.querySelector('input[data-enzyme=\"PvuII\"]')", 5000));
    await s.click("//input[@data-enzyme='Acc65I']");
    await enzymeChoice("Digest enzyme list", "common");
    check("Changing Digest's source retains an explicitly chosen non-common enzyme", await s.waitFor("document.querySelector('[aria-label=\"Digest enzyme list\"]')?.value === 'common' && document.querySelector('input[data-enzyme=\"Acc65I\"]')?.checked && document.querySelector('[aria-label=\"Which map enzymes to show\"] [aria-checked=\"true\"]')?.dataset.value === 'personal'", 5000));
    await s.click("//button[contains(@class,'sv-dialog-close')]");
    await s.exec("window.__strandivo.command('simulate-cloning');");
    await s.waitFor("document.querySelector('[aria-label=\"Cloning method\"]')", 5000);
    await s.exec("Array.from(document.querySelectorAll('[aria-label=\"Cloning method\"] button')).find(b => b.textContent === 'Restriction & ligation').click();");
    check("Restriction cloning starts with the personal source", await s.waitFor("document.querySelector('[aria-label=\"Cloning enzyme list\"]')?.value === 'personal' && document.querySelector('[aria-label=\"First vector enzyme\"]')", 5000));
    await enzymeChoice("First vector enzyme", "Acc65I");
    await s.waitFor("document.querySelector('[aria-label=\"First vector enzyme\"]')?.value === 'Acc65I'", 5000);
    await enzymeChoice("Cloning enzyme list", "common");
    check("Restriction cloning keeps the selected enzyme through a source change", await s.waitFor("document.querySelector('[aria-label=\"Cloning enzyme list\"]')?.value === 'common' && document.querySelector('[aria-label=\"First vector enzyme\"]')?.value === 'Acc65I'", 5000));
    await s.exec("Array.from(document.querySelectorAll('[aria-label=\"Cloning method\"] button')).find(b => b.textContent === 'Gibson').click();");
    check("Gibson's note says an added overlap is split only between two PCR pieces", await s.waitFor("document.querySelector('.sv-clone-method-note')?.textContent === \"Pieces join on overlaps they share, or on 20 bases added by PCR primers, split between neighbours when both are PCR pieces.\"", 5000));
    await s.exec("Array.from(document.querySelectorAll('[aria-label=\"Cloning method\"] button')).find(b => b.textContent === 'In-Fusion').click();");
    check("In-Fusion's note says one PCR piece's primer adds the bases from its neighbour", await s.waitFor("document.querySelector('.sv-clone-method-note')?.textContent === \"Pieces join on overlaps they share, or on 15 bases one PCR piece's primer adds from its neighbour.\"", 5000));
    await s.exec("Array.from(document.querySelectorAll('[aria-label=\"Cloning method\"] button')).find(b => b.textContent === 'Golden Gate').click();");
    check("Golden Gate retains its Type IIS choices", await s.waitFor("(values => values.includes('BsaI') && !values.includes('Acc65I'))(Array.from(document.querySelector('[aria-label=\"Golden Gate enzyme\"]')?.options ?? []).map(o => o.value))", 5000));
    await s.click("//button[contains(@class,'sv-dialog-close')]");
    await s.exec("document.querySelector('.sv-enzyme-chip[data-id^=\"EcoRI@\"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));");
    await s.click("//button[normalize-space()='Remove from My enzymes']");
    check("Removing a personal enzyme updates the map immediately", await s.waitFor("!document.querySelector('.sv-map-svgel text[data-id^=\"EcoRI@\"]')", 5000));
    await enzymeChoice("Which map enzymes to show", "common");
    await s.waitFor("document.querySelector('.sv-enzyme-chip[data-id^=\"EcoRI@\"]')", 5000);
    await s.exec("document.querySelector('.sv-enzyme-chip[data-id^=\"EcoRI@\"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));");
    await s.click("//button[normalize-space()='Add to My enzymes']");
    check("Adding from a site preserves the active source", await s.waitFor("document.querySelector('[aria-label=\"Which map enzymes to show\"] [aria-checked=\"true\"]')?.dataset.value === 'common'", 5000));
    await enzymeChoice("Which map enzymes to show", "personal");
    await s.waitFor("document.querySelector('.sv-map-svgel text[data-id^=\"EcoRI@\"]')", 5000);
    await s.go(`${base}/?open=/testdata/e2e/pUC19-annotated.gb`);
    check("The personal list, source and filter survive reopening", await s.waitFor("document.querySelector('[aria-label=\"Which map enzymes to show\"] [aria-checked=\"true\"]')?.dataset.value === 'personal' && document.querySelector('[aria-label=\"Map cut-site filter\"]')?.value === 'unique' && document.querySelectorAll('.sv-enzyme-chip').length === 2", 15000));
    await s.click("//button[@aria-label='Enzyme library']");
    await s.click("//button[normalize-space()='My enzymes']");
    check("The reopened checklist keeps all personal selections", await s.waitFor("Array.from(document.querySelectorAll('.sv-personal-enzyme-box-selected [data-personal-enzyme]:checked')).map(i => i.dataset.personalEnzyme).join() === 'Acc65I,EcoRI,PvuII'", 5000));
    await s.click("//button[@aria-label='Close' and contains(@class,'sv-panel-close')]");
    check("Personal enzyme changes do not mark the sequence as edited", await s.exec("return !window.__strandivo.isDirty();"));
    await enzymeChoice("Which map enzymes to show", "common");
    await enzymeChoice("Map cut-site filter", "unique6");

    await checkMapRegionDisplay(s, check, { smoke: true });
    // The map as an image, each save answered by a new file in the page's private file system.
    let mapSaves = 0;
    await checkMapImage(s, check, async label => {
      const kind = label.includes("SVG") ? "svg" : "png";
      return (await savedImages(s, "sv-map-image", `map ${++mapSaves}`, [kind]))[kind];
    });

    // --- detection, in the worker ---
    await s.exec("window.__strandivo.command('detect-features')");
    check("Detect features finds parts in the sequence", await s.waitFor("document.querySelectorAll('.sv-dialog .sv-detect-row').length > 0", 30000));
    const offered = await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-detect-row .sv-detect-name')).map(e => e.textContent)");
    check("pUC19's origin is among them, and AmpR, already in the file, isn't", offered.includes("ori") && !offered.includes("AmpR"), offered.join(", "));
    await s.shot("01-detect");
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);

    // --- a plate of clones, aligned in the worker ---
    const readsReady = n => `document.querySelectorAll('.sv-read-card').length === ${n} && !document.querySelector('.sv-reads.sv-busy')`;
    const added = await s.execAsync("window.__strandivo.addReadPaths(arguments[0]).then(() => done(true), e => done(String(e)));", ["/testdata/e2e/plate-bla.fasta"]);
    await s.exec("window.__strandivo.setView('reads')");
    check("A plate of reads aligns", added === true && (await s.waitFor(readsReady(6), 60000)), String(added));
    await s.click("//*[contains(@class,'sv-reads-cov')]//button[starts-with(normalize-space(.),'Clones')]");
    const rowsOf = "return Array.from(document.querySelectorAll('.sv-clonetab tbody tr')).map(r => [r.title.split(', '), ...Array.from(r.cells).map(c => c.textContent)])";
    const rows = (await s.waitFor("document.querySelectorAll('.sv-clonetab tbody tr').length > 0", 5000)) ? await s.exec(rowsOf) : [];
    const row = (list, name) => list.find(r => r[0].includes(name)) || [];
    const a01 = row(rows, "A01_bla");
    // The same clones and differences as the desktop's e2e finds with the native core.
    check("Identical clones share a row, with their change", a01[0]?.includes("A02_bla") && /AmpR W163R/.test(a01[4]), JSON.stringify(a01));
    check(
      "The clone table flags a stop and a frameshift",
      /Stop/.test(row(rows, "A03_bla")[3]) && /W163\*/.test(row(rows, "A03_bla")[4]) && /Frameshift/.test(row(rows, "A05_bla")[3]) && /fs/.test(row(rows, "A05_bla")[4]),
      JSON.stringify([row(rows, "A03_bla"), row(rows, "A05_bla")])
    );
    await s.shot("02-clone-table");

    // --- a panic in the core: reported, and the next request still answered ---
    const trapped = await s.execAsync("window.__strandivo.trapCore().then(() => done('no error'), e => done(e.message));");
    check("A panic in the core fails its request with the panic's message", /stopped unexpectedly.*capacity overflow/s.test(trapped), trapped);
    // Reading TAG as Q aligns the plate again.
    const a06Shows = text => `${readsReady(6)} && Array.from(document.querySelectorAll('.sv-clonetab tbody tr')).some(r => r.title.split(', ').includes('A06_bla') && /${text}/.test(r.cells[3].textContent))`;
    await s.exec("window.__strandivo.saveSettings({ amberAsQ: true })");
    const amber = (await s.waitFor(a06Shows("W163Q"), 30000)) ? row(await s.exec(rowsOf), "A06_bla") : [];
    check("After it, the core aligns the plate again (A06's amber stop as W163Q)", /W163Q/.test(amber[4] ?? ""), JSON.stringify(amber));
    check("No alignment failed along the way", !(await s.exec("return Array.from(document.querySelectorAll('.ps-toast')).some(t => /failed/i.test(t.textContent))")));
    await s.shot("03-after-panic");
    // Interrupt one request, then retry through the real worker.
    await s.exec(`
      window.__strandivoAlign = async () => {
        delete window.__strandivoAlign;
        throw new Error("Interrupted for test");
      };
      document.querySelector('.sv-reads-list-actions button[title="Align the reads again"]').click();
    `);
    check("A failed alignment shows the error and removes the old results", await s.waitFor(`${readsReady(6)} && document.querySelector('.sv-reads-cov [role=alert]')?.textContent.includes('Interrupted for test') && !document.querySelector('.sv-clonetab tbody tr')`, 5000));
    await s.click("//*[contains(@class,'sv-reads-cov')]//button[normalize-space()='Retry']");
    check("Retry restores the results for the same reads", await s.waitFor(a06Shows("W163Q"), 30000));
    // Both a file behind Home and the active file on Info must wait for Reads.
    for (const home of [true, false]) {
      const hiddenCalls = await s.execAsync(`
        const w = window.__strandivo;
        const tab = w.activeTab();
        const home = arguments[0];
        if (home) w.showHome();
        else w.setView("info");
        let calls = 0;
        window.__strandivoAlign = async () => { calls++; throw new Error("Hidden refresh"); };
        w.saveSettings({ amberAsQ: !home }).then(() => {
          delete window.__strandivoAlign;
          if (home) w.showTab(tab);
          else w.setView("reads");
          done(calls);
        });
      `, home);
      const where = home ? "Home" : "Info";
      check(`Changing settings on ${where} starts no alignment`, hiddenCalls === 0, String(hiddenCalls));
      const ready = await s.waitFor(`${readsReady(6)} && document.querySelector('.sv-clonetab tbody tr') !== null`, 30000);
      const actual = ready ? row(await s.exec(rowsOf), "A06_bla")[4] : null;
      const expected = home ? row(rows, "A06_bla")[4] : amber[4];
      check(`Returning from ${where} shows results with the new settings`, !!actual && actual === expected, String(actual));
    }
    // The quality setting's Change link opens Settings at its tab, over the file.
    await s.click("//*[contains(@class,'sv-reads-list-foot')]//button[normalize-space()='Change']");
    const linkedTab = (await s.waitFor("document.querySelector('.sv-panel-settings .ps-settings')", 5000))
      ? await s.exec("const t = document.querySelector('.sv-panel-settings [role=tab][aria-selected=true]'); return t ? [t.textContent, !!document.getElementById(t.getAttribute('aria-controls'))?.textContent.includes('Minimum quality')] : null")
      : null;
    check("The Reads tab's Change link opens Settings at Sequencing", JSON.stringify(linkedTab) === JSON.stringify(["Sequencing", true]), JSON.stringify(linkedTab));
    await s.exec("window.__strandivo.menu('settings')");
    await s.waitFor("!document.querySelector('.sv-panel')", 3000);

    // --- what Home and Settings say in a browser ---
    await s.exec("window.__strandivo.showHome()");
    const homeLine = await s.exec("const p = document.querySelector('.sv-home-web'); return p ? { text: p.textContent, href: p.querySelector('a')?.href ?? '' } : null");
    check(
      "Home says the files never leave the computer, and links to how",
      /^Runs in your browser\. Your files never leave this computer\./.test(homeLine?.text ?? "") && /\/privacy#the-browser-version$/.test(homeLine?.href ?? ""),
      JSON.stringify(homeLine)
    );
    await s.exec("window.__strandivo.menu('settings')");
    await s.waitFor("document.querySelector('.sv-panel-settings .ps-settings')", 5000);
    const settings = await s.exec(
      "const p = document.querySelector('.sv-panel-settings'); const box = Array.from(p?.querySelectorAll('label') ?? []).find(l => /Share anonymous usage statistics/.test(l.textContent))?.querySelector('input'); return { updates: /Check for updates/.test(p?.textContent ?? ''), shared: box ? box.checked : null }"
    );
    check("Settings offers no update checks in a browser, and statistics stay as turned off", settings.updates === false && settings.shared === false, JSON.stringify(settings));
    // In tabs: the arrow keys move along them, and Settings opens again at the last one.
    const tabNames = await s.exec("return Array.from(document.querySelectorAll('.sv-panel-settings [role=tab]')).map(t => t.textContent)");
    check("Settings is in tabs, the last about privacy alone in a browser", tabNames.length === 6 && tabNames[0] === "General" && tabNames.at(-1) === "Privacy", JSON.stringify(tabNames));
    await s.click("//*[contains(@class,'sv-panel-settings')]//button[@role='tab' and normalize-space()='Primers']", "xpath");
    await s.exec("document.querySelector('.sv-panel-settings [role=tab][aria-selected=true]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))");
    const onTab = "const t = document.querySelector('.sv-panel-settings [role=tab][aria-selected=true]'); return t ? [t.textContent, document.activeElement === t, !!document.getElementById(t.getAttribute('aria-controls'))?.textContent.includes('Minimum quality')] : null";
    check("The right arrow key moves to the next tab and shows it", JSON.stringify(await s.exec(onTab)) === JSON.stringify(["Sequencing", true, true]), JSON.stringify(await s.exec(onTab)));
    await s.shot("04-settings");
    await s.exec("window.__strandivo.menu('settings')");
    await s.waitFor("!document.querySelector('.sv-panel')", 3000);
    await s.exec("window.__strandivo.menu('settings')");
    await s.waitFor("document.querySelector('.sv-panel-settings .ps-settings')", 5000);
    check("Settings opens again at the tab last shown", (await s.exec(onTab))?.[0] === "Sequencing", JSON.stringify(await s.exec(onTab)));
    await s.exec("window.__strandivo.menu('settings')");
    await s.waitFor("!document.querySelector('.sv-panel')", 3000);

    // --- the menu, in place of a menu bar ---
    await s.exec("window.__strandivo.showHome()");
    await s.click("//button[@aria-label='Menu']");
    const groups = await s.exec("return Array.from(document.querySelectorAll('.ps-context-menu > button')).map(b => b.textContent)");
    check("The app bar's menu has the menu bar's groups", groups.join() === "File,Edit,View,Tools,Window,Help", groups.join());
    await s.click("//*[contains(@class,'ps-context-menu')]/button[normalize-space()='File']");
    const fileItems = await s.exec("return Array.from(document.querySelectorAll('.ps-context-sub button')).map(b => ({ label: b.firstChild.textContent, key: b.querySelector('.ps-context-key')?.textContent ?? '', on: !b.disabled }))");
    const item = label => fileItems.find(i => i.label === label) ?? {};
    check(
      "It shows the keys that work in a browser, and greys out what needs a file",
      item("New Sequence").key === "Ctrl+Alt+N" && item("Open…").key === "Ctrl+O" && item("Close Tab").key === "" && item("Open…").on && !item("Save").on,
      JSON.stringify(fileItems)
    );
    await s.shot("05-menu");
    await s.press("\uE00C"); // Escape
    // Help → What's New…: the notes of the version this page is, built in.
    await s.click("//button[@aria-label='Menu']");
    await s.click("//*[contains(@class,'ps-context-menu')]/button[normalize-space()='Help']");
    await s.click("//*[contains(@class,'ps-context-sub')]//button[normalize-space()=\"What's New…\"]");
    const pkgVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
    check(
      "Help → What's New… shows this version's notes",
      await s.waitFor(`document.querySelector('.sv-dialog-title')?.textContent === "What's new in Strandivo ${pkgVersion}" && !!document.querySelector('.sv-dialog .sv-whats-new')`, 3000),
      await s.exec("return document.querySelector('.sv-dialog')?.textContent ?? 'no dialog'")
    );
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Close']");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    const CTRL = "\uE009";
    const ALT = "\uE00A";
    await s.exec("document.activeElement?.blur()");
    await s.press("n", [CTRL, ALT]);
    check("Ctrl+Alt+N makes a new sequence, as the browser keeps Ctrl+N", await s.waitFor("window.__strandivo.tabs().includes('Untitled')", 5000));
    // Hold the writer open, first across Close → Save, then across two Saves.
    const race = await s.execAsync(`
      (async () => {
        const tab = window.__strandivo;
        const store = tab.store;
        const writes = [];
        const recent = localStorage.getItem("ps.recentFiles");
        let release;
        window.__strandivoSave = async (_name, text) => {
          writes.push(text);
          if (writes.length < 3) await new Promise(resolve => { release = resolve; });
        };
        const until = async condition => {
          for (let i = 0; i < 100 && !condition(); i++) await new Promise(r => setTimeout(r, 20));
          if (!condition()) throw new Error("Timed out after " + writes.length + " writes");
        };
        try {
          store.apply({ ...store.data, name: "Save probe", sequence: "ACGT" }, "Edit");
          tab.setView("info");
          const closing = tab.closeTab();
          document.querySelector(".ps-modal-buttons .ps-btn-primary").click();
          await until(() => writes.length === 1);
          const field = document.querySelector('.ps-info input.ps-field-input[type="text"]');
          field.value = "during-write";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          release();
          await closing;
          const kept = window.__strandivo.store === store && tab.isDirty() && !writes[0].includes("during-write");
          if (!kept) return { kept };
          tab.command("save");
          await until(() => writes.length === 2);
          store.apply({ ...store.data, name: "Saved again" }, "Rename");
          tab.command("save");
          release();
          await until(() => !tab.isDirty());
          return { kept, latest: writes.length === 3 && writes[1].includes("during-write") && writes[2].includes("Saved_again") };
        } finally {
          release?.();
          delete window.__strandivoSave;
          if (recent === null) localStorage.removeItem("ps.recentFiles");
          else localStorage.setItem("ps.recentFiles", recent);
        }
      })().then(done, e => done({ error: String(e) }));`);
    check("Close → Save keeps a tab open for a lab field edited during the write", race.kept, JSON.stringify(race));
    check("A second Save writes the later edit after the first write finishes", race.latest, JSON.stringify(race));
    await s.exec("window.__strandivo.closeTab()");

    // --- opening and saving a file the browser has a handle to (Chrome and Edge) ---
    // The file pickers are stood in for with files in the page's private file system, whose
    // handles are real ones: the app reads, writes and keeps them as it would a user's.
    const fileText = "return (async () => { const root = await navigator.storage.getDirectory(); return (await (await root.getFileHandle(arguments[0])).getFile()).text(); })()";
    const opened = await s.execAsync(`
      (async () => {
        const root = await navigator.storage.getDirectory();
        const text = await (await fetch('/testdata/e2e/pUC19-annotated.gb')).text();
        const file = await root.getFileHandle('pUC19-handle.gb', { create: true });
        const out = await file.createWritable();
        await out.write(text);
        await out.close();
        window.showOpenFilePicker = async () => [file];
        window.showSaveFilePicker = async () => root.getFileHandle('pUC19-copy.gb', { create: true });
        window.__strandivo.menu('open');
      })().then(() => done(true), e => done(String(e)));`);
    check("Open… opens the file the browser's picker gave", opened === true && (await s.waitFor("window.__strandivo.tabs().includes('pUC19-handle.gb') && window.__strandivo.store", 15000)), String(opened));
    const leaving = "const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented;";
    check("Leaving the page isn't asked about with nothing unsaved", !(await s.exec(leaving)));
    // Invert Selection is in the menu with no key, as browsers keep Ctrl+Shift+I and ⇧⌘I.
    const lac = await s.exec("const s = window.__strandivo.store; const f = s.data.features.find(x => x.name === 'lacZ-alpha'); s.selectRange({ start: f.start, end: f.end }, { kind: 'feature', id: f.id }, 'e2e'); return { start: f.start, end: f.end };");
    await s.click("//button[@aria-label='Menu']");
    await s.click("//*[contains(@class,'ps-context-menu')]/button[normalize-space()='Edit']");
    const editItems = await s.exec("return Array.from(document.querySelectorAll('.ps-context-sub button')).map(b => ({ label: b.firstChild.textContent, key: b.querySelector('.ps-context-key')?.textContent ?? '' }))");
    const editAt = label => editItems.findIndex(i => i.label === label);
    check("The menu has Invert Selection after Select All, with no key in a browser", editAt("Invert Selection") === editAt("Select All") + 1 && editItems[editAt("Invert Selection")]?.key === "", JSON.stringify(editItems));
    await s.click("//*[contains(@class,'ps-context-sub')]//button[normalize-space()='Invert Selection']");
    check("Invert Selection selects the rest of the plasmid, across the origin", await s.waitFor(`window.__strandivo.store.selection.range?.start === ${lac.end + 1} && window.__strandivo.store.selection.range?.end === ${lac.start - 1}`, 3000), JSON.stringify(await s.exec("return window.__strandivo.store.selection.range")));
    await s.exec("const s = window.__strandivo.store; s.apply({ ...s.data, name: 'pUC19 from the browser' }, 'Rename');");
    check("With unsaved changes, the browser asks before leaving", await s.exec(leaving));
    await s.exec("window.__strandivo.command('save')");
    await s.waitFor("!window.__strandivo.isDirty()", 5000);
    const inPlace = await s.exec(fileText, "pUC19-handle.gb");
    check("Save writes over the file it opened", /^LOCUS {7}pUC19_from_the_browser/.test(inPlace), inPlace.slice(0, 40));
    await s.exec("window.__strandivo.command('save-as')");
    const copied = (await s.waitFor("window.__strandivo.tabs().includes('pUC19-copy.gb')", 5000)) ? await s.exec(fileText, "pUC19-copy.gb") : "";
    check("Save As writes the file chosen in the browser's save dialog, and the tab follows it", /^LOCUS {7}pUC19_from_the_browser/.test(copied), copied.slice(0, 40));

    // --- the Digest dialog's gel as an image, saved through the browser's save dialog ---
    await s.exec("window.__strandivo.command('digest')");
    await s.waitFor("document.querySelector('.sv-dialog .sv-digest .sv-gel')", 5000);
    for (const enzyme of ["EcoRI", "HindIII"]) await s.click(`//*[contains(@class,'sv-dialog')]//input[@data-enzyme='${enzyme}']`);
    await s.waitFor("document.querySelectorAll('.sv-dialog .sv-digest-row').length === 2", 3000);
    const gelSaved = await savedImages(s, "sv-dialog-foot", "pUC19 gel");
    check(
      "The gel saves as an SVG through the browser's save dialog, styles and key included",
      standaloneSvg(gelSaved.svg) && gelSaved.svg.includes(">Simulated agarose gel<") && gelSaved.svg.includes(" · EcoRI, HindIII · 2,635 + 51 bp<"),
      gelSaved.svg.slice(0, 200)
    );
    check("And as a sharp PNG that says its resolution", gelSaved.png?.png && Math.max(gelSaved.png.width, gelSaved.png.height) >= 2000 && gelSaved.png.dpi, JSON.stringify(gelSaved.png));
    // Its pixels, decoded in the page: the gel is painted, the paper reaches the last pixel, and the resolution is the SVG's size.
    check("The Digest gel's PNG has the gel drawn on it, not only the paper", inked(gelSaved.png), JSON.stringify(gelSaved.png));
    check("The Digest gel's PNG is opaque to its last column and row, as a gel has no transparent background", opaqueToEdge(gelSaved.png), JSON.stringify(gelSaved.png));
    const gelFit = resolutionFits(gelSaved.png, gelSaved.svg);
    check("The Digest gel's PNG says the resolution that sets it at the SVG's size", gelFit.ok, gelFit.detail);
    await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space(.)='Done']");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);
    check(
      "Recent files keep files with a handle, shown by name",
      await s.exec("window.__strandivo.showHome(); return Array.from(document.querySelectorAll('.sv-home-recent-name')).map(e => e.textContent).includes('pUC19-copy.gb') && Array.from(document.querySelectorAll('.sv-home-recent-dir')).every(e => !e.textContent.includes('web:'));")
    );

    // --- Home's folders and remembered reads (Chrome and Edge) ---
    // A folder in the page's private file system stands in for one the user picks; a read
    // outside it for one picked on its own. Their handles are real, and kept in IndexedDB.
    const made = await s.execAsync(`
      (async () => {
        const root = await navigator.storage.getDirectory();
        const put = async (dir, name, url) => {
          const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
          await out.write(await (await fetch(url)).arrayBuffer());
          await out.close();
          return dir.getFileHandle(name);
        };
        const lab = await root.getDirectoryHandle('Lab', { create: true });
        await put(lab, 'pUC19.gb', '/testdata/e2e/pUC19-annotated.gb');
        await put(lab, '.hidden.gb', '/testdata/e2e/pUC19-annotated.gb');
        await put(await lab.getDirectoryHandle('plasmids', { create: true }), 'pIB2-SEC13-mEGFP.dna', '/testdata/snapgene/pIB2-SEC13-mEGFP.dna');
        const sage = await put(await lab.getDirectoryHandle('reads', { create: true }), 'sage-sample.ab1', '/testdata/sanger/sage-sample.ab1');
        const plate = await put(root, 'plate-bla.fasta', '/testdata/e2e/plate-bla.fasta');
        window.showDirectoryPicker = async () => lab;
        window.showOpenFilePicker = async () => [sage, plate];
        window.showSaveFilePicker = async () => (await lab.getDirectoryHandle('reads')).getFileHandle('pUC19 reads.svcheck', { create: true });
      })().then(() => done(true), e => done(String(e)));`);
    await s.click("(//button[normalize-space()='Add folder…'])[1]");
    const listed = (await s.waitFor("window.__strandivo.libraryNames().includes('pIB2-SEC13-mEGFP.dna')", 20000)) ? await s.exec("return window.__strandivo.libraryNames()") : [];
    check("Add folder… lists the sequence files in a folder and its subfolders", made === true && listed.includes("pUC19.gb") && !listed.includes(".hidden.gb"), `${made}: ${listed.join(", ")}`);
    check("Home shows the folder by its name, never its key", await s.exec("return document.querySelector('.sv-home-folder-name')?.textContent === 'Lab' && !document.querySelector('.sv-home').innerHTML.includes('web:')"));
    await s.shot("06-folder");
    const recovery = await s.execAsync(`
      (async () => {
        const folder = JSON.parse(localStorage.getItem("strandivo.libraryFolders")).find(f => f.endsWith("/Lab"));
        const refresh = () => window.__strandivo.addLibraryFolder(folder);
        const listed = () => window.__strandivo.libraryNames().includes("pUC19.gb");
        const warning = () => document.querySelector(".sv-home-group .sv-text-warn")?.textContent ?? "";
        try {
          window.__strandivoListFolder = async () => { throw new Error("Folder offline"); };
          await refresh();
          const kept = listed() && warning().includes("cached files");
          window.__strandivoListFolder = async () => [];
          await refresh();
          return { kept, cleared: !listed() && !warning() };
        } finally {
          delete window.__strandivoListFolder;
          await refresh();
        }
      })().then(done, e => done(String(e)));`);
    check("Home keeps cached rows on a folder error, clears them on an empty listing and recovers",
      recovery?.kept && recovery.cleared && (await s.exec("return window.__strandivo.libraryNames().includes('pUC19.gb')")), JSON.stringify(recovery));
    const openFromHome = async name => {
      await s.exec("window.__strandivo.showHome()");
      await s.click(`//button[contains(@class,'sv-home-open') and normalize-space()='${name}']`);
      return s.waitFor(`window.__strandivo.tabs().includes('${name}') && window.__strandivo.store`, 15000);
    };
    await openFromHome("pUC19.gb");
    await s.exec("window.__strandivo.command('add-reads')");
    check("Reads picked in the browser's picker are added", await s.waitFor(readsReady(7), 60000));
    await s.exec("window.__strandivo.closeTab()");
    await openFromHome("pUC19.gb");
    await s.exec("window.__strandivo.setView('reads')");
    check("They are remembered, and come back when the file opens again", await s.waitFor(readsReady(7), 60000));
    await s.click("//button[normalize-space()='Save check…']");
    const inLab = "return (async () => { let d = await navigator.storage.getDirectory(); const parts = arguments[0].split('/'); for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p); return (await (await d.getFileHandle(parts.at(-1))).getFile()).text(); })()";
    const savedCheck = (await s.waitFor("Array.from(document.querySelectorAll('.ps-toast')).some(t => /Saved pUC19 reads.svcheck/.test(t.textContent))", 5000))
      ? JSON.parse(await s.exec(inLab, "Lab/reads/pUC19 reads.svcheck"))
      : null;
    check(
      "Save check… in the folder writes paths relative to it, and a read from elsewhere by name",
      savedCheck?.reference === "../pUC19.gb" && savedCheck.version === 2 && savedCheck.reads.some(r => r.path === "sage-sample.ab1") &&
        savedCheck.reads.filter(r => r.path === "plate-bla.fasta").map(r => r.record?.index).join() === "0,1,2,3,4,5",
      JSON.stringify(savedCheck)
    );

    // A later visit: the folder and the reads, through the handles kept in IndexedDB.
    await s.go(`${base}/`);
    check("After a reload, Home lists the folder again", await s.waitFor("window.__strandivo?.libraryNames().includes('pUC19.gb')", 20000));
    await openFromHome("pUC19.gb");
    await s.exec("window.__strandivo.setView('reads')");
    check("The file's reads come back too", await s.waitFor(readsReady(7), 60000));
    const checkOpened = await s.execAsync(`
      (async () => {
        const root = await navigator.storage.getDirectory();
        const reads = await (await root.getDirectoryHandle('Lab')).getDirectoryHandle('reads');
        window.showOpenFilePicker = async () => [await reads.getFileHandle('pUC19 reads.svcheck')];
        window.__strandivo.menu('open');
      })().then(() => done(true), e => done(String(e)));`);
    const askedForRead = "Array.from(document.querySelectorAll('.sv-reads-offer button')).some(b => /^Add the read this check lists/.test(b.textContent))";
    check("A check in the folder opens with its reads there, and asks for one from elsewhere", checkOpened === true && (await s.waitFor(askedForRead, 20000)), String(checkOpened));
    await s.execAsync("navigator.storage.getDirectory().then(r => r.getFileHandle('plate-bla.fasta')).then(f => { window.showOpenFilePicker = async () => [f]; done(true); }, e => done(String(e)));");
    await s.click("//*[contains(@class,'sv-reads-offer')]//button[starts-with(normalize-space(),'Add the read')]");
    const offerGone = "!document.querySelector('.sv-reads-offer:not([hidden])')";
    check("The read chosen is matched by name and added with the others", await s.waitFor(`${offerGone} && ${readsReady(7)}`, 60000));
    await s.shot("07-check-in-folder");

    // --- a browser without them (Safari and Firefox): a file input, and downloads ---
    await s.exec(`
      window.showOpenFilePicker = undefined;
      window.showSaveFilePicker = undefined;
      window.showDirectoryPicker = undefined;
      window.__e2eDownloads = [];
      // Each download's own contents: the page's policy lets nothing fetch a blob: address.
      const made = new Map();
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = blob => { const url = create(blob); made.set(url, blob); return url; };
      HTMLAnchorElement.prototype.click = function () { if (this.download) window.__e2eDownloads.push({ name: this.download, blob: made.get(this.href) }); };
      // Headless Chrome can't show a file dialog and cancels it at once, which the app takes
      // for Cancel: the dialog is stood in for by WebDriver handing the input a file.
      const click = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function () { if (this.type !== 'file') click.call(this); };
      window.__strandivo.menu('open');`);
    const snapgene = path.join(testdata, "snapgene", "pIB2-SEC13-mEGFP.dna");
    const input = await s.waitFor("document.querySelector('input.sv-file-input')", 5000);
    check("Open… falls back to a file input", input);
    if (input) await s.keys("input.sv-file-input", snapgene);
    check("The file input opens a SnapGene file", await s.waitFor("window.__strandivo.tabs().includes('pIB2-SEC13-mEGFP.dna') && document.querySelector('.sv-map-svgel .sv-map-feature')", 20000));
    check("The SnapGene file's primers come with it", (await s.exec("return window.__strandivo.store?.data.primers.map(p => p.name) ?? []")).includes("A206K.REV"));
    await s.exec("window.__strandivo.command('save')");
    const downloaded = (await s.waitFor("window.__e2eDownloads.length === 1", 5000))
      ? await s.execAsync("const d = window.__e2eDownloads[0]; d.blob.text().then(t => done({ name: d.name, text: t.slice(0, 12) }), e => done(String(e)));")
      : null;
    check("Save, which can't write over it, downloads a GenBank copy", downloaded?.name === "pIB2-SEC13-mEGFP.gb" && downloaded.text.startsWith("LOCUS"), JSON.stringify(downloaded));
    const told = "return Array.from(document.querySelectorAll('.ps-toast')).filter(t => /each save is a new download/.test(t.textContent)).length";
    check("The first download says why", (await s.exec(told)) === 1);
    await s.exec("window.__strandivo.command('save')");
    await s.waitFor("window.__e2eDownloads.length === 2", 5000);
    check("The second doesn't say it again", (await s.exec(told)) === 1);
    await s.shot("08-downloaded");
    await s.exec("window.__strandivo.showHome()");
    check(
      "Without folders, Home lists the files opened during the visit, and says why",
      await s.waitFor("/can't keep folders/.test(document.querySelector('.sv-home-note-line')?.textContent) && window.__strandivo.libraryNames().includes('pIB2-SEC13-mEGFP.dna') && document.querySelector('.sv-home-side section').hidden", 10000)
    );

    // --- dropping files ---
    // One or more files in a single DataTransfer, from URLs or inline text.
    const dropFiles = `
      (async () => {
        const dt = new DataTransfer();
        for (const spec of arguments[0]) {
          const data = spec.url ? await (await fetch(spec.url)).arrayBuffer() : spec.text;
          dt.items.add(new File([data], spec.name));
        }
        const fire = type => document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
        fire('dragenter');
        window.__e2eOverlay = document.querySelector('.ps-drop-overlay').classList.contains('ps-visible');
        window.__e2eOverlayText = document.querySelector('.ps-drop-overlay')?.textContent ?? '';
        fire('dragover');
        fire('drop');
      })().then(() => done(window.__e2eOverlay), e => done(String(e)));`;
    const drop = (file, url) => `
      (async () => {
        const dt = new DataTransfer();
        dt.items.add(new File([${url ? `await (await fetch('${url}')).arrayBuffer()` : "arguments[0]"}], '${file}'));
        const fire = type => document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
        fire('dragenter');
        window.__e2eOverlay = document.querySelector('.ps-drop-overlay').classList.contains('ps-visible');
        window.__e2eOverlayText = document.querySelector('.ps-drop-overlay')?.textContent ?? '';
        fire('dragover');
        fire('drop');
      })().then(() => done(window.__e2eOverlay), e => done(String(e)));`;
    await s.exec("window.__strandivo.showHome()");
    {
      const count = await s.exec("return window.__strandivo.tabs().length");
      await s.execAsync(drop("warnings.gb"), `LOCUS       sample 10 bp DNA linear
FEATURES             Location/Qualifiers
     misc_feature    2..999
                     /label="example"
     misc_feature    3..200
                     /label="other"
ORIGIN
        1 aaaaaaaaaa
//
`);
      const notice = "document.querySelector('.sv-import-warnings')";
      const shown = await s.waitFor(`window.__strandivo.tabs().includes('warnings.gb') && ${notice}?.textContent.includes('2 warnings')`, 10000);
      check("Opening a corrected file shows one notice for both warnings", shown && await s.exec("return document.querySelectorAll('.sv-import-warnings').length === 1"));
      if (shown) {
        await s.click("//*[contains(@class,'sv-import-warnings')]//button[starts-with(.,'Show warnings')]");
        const details = await s.exec("return Array.from(document.querySelectorAll('.sv-import-list li'), li => li.textContent)");
        check("Import warnings give corrected positions in file coordinates",
          details.length === 2 && details.every(line => line.includes("position 10.")) && details.some(line => line.includes("example")) && details.some(line => line.includes("other")), JSON.stringify(details));
        await s.click("//button[contains(@class,'sv-dialog-close')]");
        await s.click("//*[contains(@class,'sv-import-warnings')]//button[.='Dismiss']");
        await s.exec("const w = window.__strandivo; const tab = w.activeTab(); w.showHome(); w.showTab(tab);");
        check("A dismissed warning stays dismissed on returning to the file", await s.exec(`return !!window.__strandivo.store && !${notice}`));
      }
      await s.exec("if (window.__strandivo.tabs().includes('warnings.gb')) window.__strandivo.closeTab()");
      await s.waitFor(`window.__strandivo.tabs().length === ${count}`, 5000);
      await s.exec("window.__strandivo.showHome()");
    }
    const overlay = await s.execAsync(drop("dropped.gb", "/testdata/e2e/pUC19-annotated.gb"));
    check("A file dragged over the window shows where it will go", overlay === true, String(overlay));
    check("A file dropped on Home opens in a tab", await s.waitFor("window.__strandivo.tabs().includes('dropped.gb') && window.__strandivo.store", 15000));
    check("Turning an uploaded map leaves no upload key in saved rotations", await s.exec(`
      const rotate = document.querySelector('input[aria-label="Rotate"]');
      rotate.value = "83";
      rotate.dispatchEvent(new Event("input"));
      return rotate.value === "83" && !Object.keys(JSON.parse(localStorage.getItem("strandivo.mapRotations") || "{}")).some(k => k.startsWith("upload:"));
    `));
    await s.execAsync(drop("sage-sample.ab1", "/testdata/sanger/sage-sample.ab1"));
    check("A trace dropped on a file is added to its reads", await s.waitFor(readsReady(1), 20000));
    check("Held only for the visit, the reads aren't remembered, and the Reads tab says so", await s.exec("return /can't remember reads/.test(document.querySelector('.sv-reads-forgets')?.textContent)"));
    const downloads = await s.exec("return window.__e2eDownloads.length");
    await s.click("//button[normalize-space()='Save check…']");
    const checkText = (await s.waitFor(`window.__e2eDownloads.length === ${downloads + 1}`, 5000))
      ? await s.execAsync("window.__e2eDownloads.at(-1).blob.text().then(done, e => done(String(e)));")
      : "";
    const downloadedCheck = (() => {
      try {
        return JSON.parse(checkText);
      } catch {
        return null;
      }
    })();
    check("Save check… downloads a check naming the files beside it", downloadedCheck?.reference === "dropped.gb" && downloadedCheck.reads[0]?.path === "sage-sample.ab1", checkText.slice(0, 200));
    await s.shot("09-dropped");
    // Opened again, its sequence is the open tab of that name, and its read is asked for.
    const sage = path.join(testdata, "sanger", "sage-sample.ab1");
    await s.execAsync(drop("dropped reads.svcheck"), checkText);
    check("A check opened there finds its sequence among the open files, and asks for its reads", await s.waitFor(askedForRead, 10000));
    await s.click("//*[contains(@class,'sv-reads-offer')]//button[starts-with(normalize-space(),'Add the read')]");
    if (await s.waitFor("document.querySelector('input.sv-file-input')", 5000)) await s.keys("input.sv-file-input", sage);
    check("The read chosen is matched by name", await s.waitFor(`${offerGone} && ${readsReady(1)}`, 20000));
    // A check whose sequence isn't open asks for its files first.
    await s.exec("window.__strandivo.showHome()");
    await s.execAsync(drop("pUC19 reads.svcheck"), JSON.stringify({ strandivo: "read check", version: 1, reference: "pUC19-annotated.gb", reads: [{ path: "sage-sample.ab1", clone: null }] }));
    check("A check whose sequence isn't open asks for its files", await s.waitFor("/Choose pUC19-annotated.gb and the read this check lists/.test(document.querySelector('.ps-modal')?.textContent)", 10000));
    await s.shot("10-check-files");
    await s.click("//*[contains(@class,'ps-modal-buttons')]//button[normalize-space()='Choose files…']");
    if (await s.waitFor("document.querySelector('input.sv-file-input')", 5000)) await s.keys("input.sv-file-input", `${path.join(testdata, "e2e", "pUC19-annotated.gb")}\n${sage}`);
    check("They open matched by name, with the check's read", await s.waitFor(`window.__strandivo.tabs().includes('pUC19-annotated.gb') && window.__strandivo.store && ${readsReady(1)}`, 30000));

    // --- dropped .txt files: choice dialog, cancellation without side effects, mixed drops and handle-backed drops ---
    {
      const returnTab = await s.exec("return window.__strandivo.activeTab()");
      const closeNamed = async name => {
        const idx = await s.exec("return window.__strandivo.tabs().indexOf(arguments[0])", name);
        if (idx >= 0) {
          await s.exec("window.__strandivo.showTab(arguments[0]); window.__strandivo.closeTab();", idx);
          await s.waitFor(`!window.__strandivo.tabs().includes(${JSON.stringify(name)})`, 5000);
        }
      };
      const idbHandleCount = () =>
        s.execAsync(`
          new Promise((resolve, reject) => {
            const open = indexedDB.open('strandivo-files', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('handles', { keyPath: 'id' });
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const req = open.result.transaction('handles', 'readonly').objectStore('handles').count();
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            };
          }).then(done, e => done('ERR:' + String(e)));
        `);
      // Dispatches a browser drop whose items expose real OPFS FileSystemFileHandles.
      const dropOpfsHandles = `
        (async () => {
          const root = await navigator.storage.getDirectory();
          const handles = [];
          for (const spec of arguments[0]) {
            let dir = root;
            for (const part of spec.path.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
            const fh = await dir.getFileHandle(spec.path.at(-1), { create: true });
            if (spec.url || spec.text !== undefined) {
              const out = await fh.createWritable();
              await out.write(spec.url ? await (await fetch(spec.url)).arrayBuffer() : spec.text);
              await out.close();
            }
            handles.push(fh);
          }
          const dt = {
            types: ['Files'],
            dropEffect: 'none',
            items: handles.map(h => ({ kind: 'file', getAsFileSystemHandle: async () => h, getAsFile: () => null }))
          };
          for (const type of ['dragenter', 'dragover', 'drop']) {
            const ev = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(ev, 'dataTransfer', { value: dt });
            window.dispatchEvent(ev);
          }
        })().then(() => done(true), e => done(String(e)));`;

      // Home .txt drop opens directly as a sequence without asking.
      await s.exec("window.__strandivo.showHome()");
      await s.execAsync(dropFiles, [{ name: "home-insert.txt", url: "/testdata/e2e/bla-check.fasta" }]);
      check(
        "Dropping a .txt file on Home opens it as a sequence without asking",
        (await s.waitFor("window.__strandivo.tabs().includes('home-insert.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000)) &&
          !(await s.exec("return !!document.querySelector('.sv-dialog')"))
      );
      await closeNamed("home-insert.txt");

      // Open a fresh target plasmid tab with 0 reads.
      await s.exec("window.__strandivo.showHome()");
      await s.execAsync(dropFiles, [{ name: "txt-target.gb", url: "/testdata/e2e/pUC19-annotated.gb" }]);
      const targetReady = await s.waitFor("window.__strandivo.tabs()[window.__strandivo.activeTab()] === 'txt-target.gb' && window.__strandivo.store", 15000);
      if (targetReady) {
        // Single .txt -> Cancel leaves uploads, tabs, view, reads and storage unchanged.
        const beforeSingle = await s.exec("return { uploads: window.__strandivo.uploadCount(), tabs: window.__strandivo.tabs(), recent: localStorage.getItem('ps.recentFiles'), checks: localStorage.getItem('strandivo.readChecks') }");
        await s.execAsync(dropFiles, [{ name: "web-insert.txt", url: "/testdata/e2e/bla-check.fasta" }]);
        const overlayCopy = await s.exec("return window.__e2eOverlayText");
        check("The drop overlay says reads rather than only .ab1 files", /Drop reads to check them against this sequence/.test(overlayCopy), overlayCopy);
        const asked = await s.waitFor("/web-insert\\.txt/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000);
        check("Dropping a .txt file onto a web document opens the choice dialog", asked);
        if (asked) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await sleep(100);
          const afterCancel = await s.exec("return { uploads: window.__strandivo.uploadCount(), tabs: window.__strandivo.tabs(), view: document.querySelector('.sv-tab-active')?.dataset.tab, badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden, recent: localStorage.getItem('ps.recentFiles'), checks: localStorage.getItem('strandivo.readChecks') }");
          check(
            "Cancelling a dropped .txt on web leaves uploads, tabs, view, reads and storage untouched",
            afterCancel.uploads === beforeSingle.uploads &&
              JSON.stringify(afterCancel.tabs) === JSON.stringify(beforeSingle.tabs) &&
              afterCancel.view === "map" &&
              afterCancel.badge === true &&
              afterCancel.recent === beforeSingle.recent &&
              afterCancel.checks === beforeSingle.checks,
            JSON.stringify({ beforeSingle, afterCancel })
          );
        }

        // Escape and close button dismiss the dialog with zero side effects.
        await s.execAsync(dropFiles, [{ name: "web-insert.txt", url: "/testdata/e2e/bla-check.fasta" }]);
        const askedEsc = await s.waitFor("!!document.querySelector('.sv-dialog')", 5000);
        if (askedEsc) {
          await s.exec("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await sleep(100);
          const afterEsc = await s.exec("return { uploads: window.__strandivo.uploadCount(), tabs: window.__strandivo.tabs(), badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden }");
          check(
            "Pressing Escape on the web .txt choice dialog cancels without side effects",
            afterEsc.uploads === beforeSingle.uploads && JSON.stringify(afterEsc.tabs) === JSON.stringify(beforeSingle.tabs) && afterEsc.badge === true,
            JSON.stringify(afterEsc)
          );
        } else check("Pressing Escape on the web .txt choice dialog cancels without side effects", false, "dialog did not open");

        // Unsupported prose .txt is rejected with an error toast and allocates no upload or read.
        await s.execAsync(dropFiles, [{ name: "lab-notes.txt", text: "Hello world, these are lab notes about clone 5.\n" }]);
        const proseRejected = await s.waitFor("Array.from(document.querySelectorAll('.ps-toast')).some(t => /lab-notes\\.txt/.test(t.textContent || ''))", 5000);
        const afterProse = await s.exec("return { uploads: window.__strandivo.uploadCount(), tabs: window.__strandivo.tabs(), badge: document.querySelector('button[data-tab=reads] .sv-badge')?.hidden, dialog: !!document.querySelector('.sv-dialog') }");
        check(
          "Unsupported prose .txt on web reports an error without adding a read or upload",
          proseRejected && !afterProse.dialog && afterProse.uploads === beforeSingle.uploads && afterProse.badge === true && JSON.stringify(afterProse.tabs) === JSON.stringify(beforeSingle.tabs),
          JSON.stringify({ proseRejected, afterProse })
        );

        // Single .txt -> Open as sequence.
        await s.execAsync(dropFiles, [{ name: "web-insert.txt", url: "/testdata/e2e/bla-check.fasta" }]);
        const askedOpen = await s.waitFor("!!document.querySelector('.sv-dialog')", 5000);
        if (askedOpen) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']");
          check(
            "Choosing Open as sequence on web opens the dropped .txt in a new tab",
            await s.waitFor("window.__strandivo.tabs().includes('web-insert.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000)
          );
          await closeNamed("web-insert.txt");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('txt-target.gb'))");
        } else check("Choosing Open as sequence on web opens the dropped .txt in a new tab", false, "dialog did not open");

        // Single .txt -> Add as reads.
        await s.execAsync(dropFiles, [{ name: "web-insert.txt", url: "/testdata/e2e/bla-check.fasta" }]);
        const askedRead = await s.waitFor("!!document.querySelector('.sv-dialog')", 5000);
        if (askedRead) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Add as reads']");
          check(
            "Choosing Add as reads on web aligns the dropped .txt without opening a tab",
            (await s.waitFor(readsReady(1), 25000)) && !(await s.exec("return window.__strandivo.tabs().includes('web-insert.txt')"))
          );
        } else check("Choosing Add as reads on web aligns the dropped .txt without opening a tab", false, "dialog did not open");

        // Regression: .seq and .fastq still go straight to Reads with no dialog.
        await s.exec("window.__strandivo.setView('map')");
        await s.execAsync(dropFiles, [
          { name: "web-read.seq", url: "/testdata/e2e/c7_bla-R.fasta" },
          { name: "web-whole.fastq", url: "/testdata/e2e/pUC19-whole.fastq" }
        ]);
        check(
          "Dropped .seq and .fastq files on web still go straight to Reads without prompting",
          (await s.waitFor(readsReady(3), 30000)) && !(await s.exec("return !!document.querySelector('.sv-dialog')"))
        );

        // Mixed drop (.gb + .TXT + .ab1) in one DataTransfer -> Cancel leaves uploads and state unchanged.
        await s.exec("window.__strandivo.setView('map')");
        const beforeMix = await s.exec("return { uploads: window.__strandivo.uploadCount(), tabs: window.__strandivo.tabs() }");
        const mixedBatch = [
          { name: "web-mix-extra.gb", url: "/testdata/sanger/pUC19.gb" },
          { name: "web-mix-insert.TXT", url: "/testdata/e2e/c7_bla-F.fasta" },
          { name: "sage-sample.ab1", url: "/testdata/sanger/sage-sample.ab1" }
        ];
        await s.execAsync(dropFiles, mixedBatch);
        if (await s.waitFor("/web-mix-insert\\.TXT/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await sleep(100);
          const afterMixCancel = await s.exec("return { uploads: window.__strandivo.uploadCount(), tabs: window.__strandivo.tabs(), view: document.querySelector('.sv-tab-active')?.dataset.tab, reads: document.querySelector('button[data-tab=reads] .sv-badge')?.textContent }");
          check(
            "Cancelling a mixed web drop aborts every file without registering uploads",
            afterMixCancel.uploads === beforeMix.uploads &&
              JSON.stringify(afterMixCancel.tabs) === JSON.stringify(beforeMix.tabs) &&
              afterMixCancel.view === "map" &&
              afterMixCancel.reads === "3",
            JSON.stringify({ beforeMix, afterMixCancel })
          );
        } else check("Cancelling a mixed web drop aborts every file without registering uploads", false, "dialog did not open");

        // Mixed drop -> Open as sequence.
        await s.execAsync(dropFiles, mixedBatch);
        const askedMixOpen = await s.waitFor("!!document.querySelector('.sv-dialog')", 5000);
        if (askedMixOpen) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']");
          const openedBoth = await s.waitFor("window.__strandivo.tabs().includes('web-mix-extra.gb') && window.__strandivo.tabs().includes('web-mix-insert.TXT')", 20000);
          await closeNamed("web-mix-insert.TXT");
          await closeNamed("web-mix-extra.gb");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('txt-target.gb'))");
          check(
            "Mixed web drop with Open as sequence opens both sequence tabs and adds the .ab1 read",
            openedBoth && (await s.waitFor(readsReady(4), 25000))
          );
        } else check("Mixed web drop with Open as sequence opens both sequence tabs and adds the .ab1 read", false, "dialog did not open");

        // Mixed drop -> Add as reads.
        await s.execAsync(dropFiles, mixedBatch);
        const askedMixReads = await s.waitFor("!!document.querySelector('.sv-dialog')", 5000);
        if (askedMixReads) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Add as reads']");
          const openedExtraOnly = (await s.waitFor("window.__strandivo.tabs().includes('web-mix-extra.gb')", 20000)) &&
            !(await s.exec("return window.__strandivo.tabs().includes('web-mix-insert.TXT')"));
          await closeNamed("web-mix-extra.gb");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('txt-target.gb'))");
          check(
            "Mixed web drop with Add as reads adds the .txt and .ab1 reads and opens the .gb tab",
            openedExtraOnly && (await s.waitFor(readsReady(6), 25000))
          );
        } else check("Mixed web drop with Add as reads adds the .txt and .ab1 reads and opens the .gb tab", false, "dialog did not open");

        // Handle-backed .txt drop -> Cancel registers no IndexedDB handle; Accept persists it.
        const idbBefore = await idbHandleCount();
        const uploadsBeforeHandle = await s.exec("return window.__strandivo.uploadCount()");
        await s.execAsync(dropOpfsHandles, [{ path: ["handle-drop.txt"], url: "/testdata/e2e/bla-check.fasta" }]);
        if (await s.waitFor("/handle-drop\\.txt/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000)) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Cancel']");
          await s.waitFor("!document.querySelector('.sv-dialog')", 5000);
          await sleep(100);
          const idbAfterCancel = await idbHandleCount();
          const uploadsAfterCancel = await s.exec("return window.__strandivo.uploadCount()");
          check(
            "Cancelling a handle-backed .txt drop writes no handle to IndexedDB and allocates no upload",
            idbAfterCancel === idbBefore && uploadsAfterCancel === uploadsBeforeHandle,
            JSON.stringify({ idbBefore, idbAfterCancel, uploadsBeforeHandle, uploadsAfterCancel })
          );
        } else check("Cancelling a handle-backed .txt drop writes no handle to IndexedDB and allocates no upload", false, "dialog did not open");

        await s.execAsync(dropOpfsHandles, [{ path: ["handle-drop.txt"], url: "/testdata/e2e/bla-check.fasta" }]);
        const askedHandleAccept = await s.waitFor("!!document.querySelector('.sv-dialog')", 5000);
        if (askedHandleAccept) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']");
          const openedHandle = await s.waitFor("window.__strandivo.tabs().includes('handle-drop.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000);
          await sleep(150);
          const idbAfterAccept = await idbHandleCount();
          check(
            "Accepting a handle-backed .txt drop persists its handle in IndexedDB and opens it",
            openedHandle && idbAfterAccept === idbBefore + 1,
            JSON.stringify({ openedHandle, idbBefore, idbAfterAccept })
          );
          await closeNamed("handle-drop.txt");
          await s.exec("window.__strandivo.showTab(window.__strandivo.tabs().indexOf('txt-target.gb'))");
        } else check("Accepting a handle-backed .txt drop persists its handle in IndexedDB and opens it", false, "dialog did not open");

        // Handle-backed .txt inside Home's Lab folder preserves its folder-key identity on accept.
        await s.execAsync(dropOpfsHandles, [{ path: ["Lab", "lab-insert.txt"], url: "/testdata/e2e/bla-check.fasta" }]);
        const askedLab = await s.waitFor("/lab-insert\\.txt/.test(document.querySelector('.sv-dialog-title')?.textContent || '')", 5000);
        if (askedLab) {
          await s.click("//*[contains(@class,'sv-dialog-foot')]//button[normalize-space()='Open as sequence']");
          const openedInLab = await s.waitFor("window.__strandivo.tabs().includes('lab-insert.txt') && window.__strandivo.store?.data.sequence.length > 0", 15000);
          const tabTitle = await s.exec("return document.querySelector('.sv-doctab.sv-on')?.title ?? ''");
          check(
            "Accepting a handle-backed .txt from a Home folder keeps its folder path identity",
            openedInLab && tabTitle === "Lab/lab-insert.txt",
            JSON.stringify({ openedInLab, tabTitle })
          );
          await closeNamed("lab-insert.txt");
        } else check("Accepting a handle-backed .txt from a Home folder keeps its folder path identity", false, "dialog did not open");

        await closeNamed("txt-target.gb");
      } else check("Target sequence opens for dropped .txt web checks", false);

      await s.exec("window.__strandivo.showTab(arguments[0])", returnTab);
    }

    const pcrPlanSourceTab = await s.exec("return window.__strandivo.activeTab()");
    // --- a circle's annotations across the origin: saved as joins, kept whole by Linear ---
    // Invented bases with a feature on each strand, a primer and a source across the origin,
    // and a CDS with a region named with a space where its qualifier's line is cut. Each save
    // is a download here, and a file is opened again by dropping its text.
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
      const summary = `
        const s = window.__strandivo.store;
        const covers = f => (f.locations ?? [f]).map(l => l.start <= l.end ? s.data.sequence.slice(l.start, l.end + 1) : s.data.sequence.slice(l.start) + s.data.sequence.slice(0, l.end + 1)).join("");
        const where = f => ({ name: f.name, start: f.start, end: f.end, strand: f.strand, locations: f.locations ?? null, bases: covers(f) });
        return { circular: s.data.circular, length: s.data.sequence.length, features: s.data.features.map(where), sources: s.data.sources.map(where),
          primers: s.data.primers.map(p => ({ name: p.name, start: p.start, end: p.end, bases: p.bases })), regions: s.data.features.find(f => f.name === "regions")?.notes.strandivo_regions ?? null };`;
      const saved = async count => ((await s.waitFor(`window.__e2eDownloads.length === ${count}`, 5000)) ? s.execAsync("window.__e2eDownloads.at(-1).blob.text().then(done, e => done(String(e)));") : "");
      const joined = text => (text.match(/join\(301\.\.366,1\.\.4\)/g) ?? []).length;
      const first = await s.exec("return window.__strandivo.tabs().length");
      const downloads = await s.exec("return window.__e2eDownloads.length");
      await s.exec("window.__strandivo.openNew(arguments[0]);", ring);
      const ringMade = await s.waitFor("window.__strandivo.store?.data.name === 'origin-test'", 5000);
      // Try an unsafe move, then a safe one, on a join across the origin.
      await s.exec(`
        const s = window.__strandivo.store;
        const f = { ...s.data.features[0], end: 29, locations: [{ start: 300, end: 320 }, { start: 19, end: 29 }] };
        s.apply({ ...s.data, features: [f, ...s.data.features.slice(1)] }, "Join parts",
          { range: { start: f.start, end: f.end }, focus: { kind: "feature", id: f.id } });
      `);
      await s.waitFor(`document.querySelector('[data-fold="feature-fields"]')`, 3000);
      const moved = await s.exec(`
        const s = window.__strandivo.store;
        const toggle = '[data-fold="feature-fields"]';
        const folded = document.querySelector(toggle).getAttribute("aria-expanded") === "false";
        if (folded) document.querySelector(toggle).click();
        const field = document.querySelector('[data-section="feature-fields"] [aria-label="Start"]');
        const change = v => { field.value = v; field.dispatchEvent(new Event("change")); };
        const before = s.data;
        change("340");
        const refused = s.data === before && field.value === "301" && !!Array.from(document.querySelectorAll(".ps-toast")).find(t => t.textContent.includes("parts of this feature"));
        change("305");
        const parts = s.data.features[0].locations;
        s.undo();
        const restored = s.data === before;
        if (restored) s.undo();
        if (folded) document.querySelector(toggle)?.click();
        return { refused, parts, restored };
      `);
      check("An unsafe endpoint edit resets the field and leaves no Undo step", moved.refused && moved.restored);
      check("Moving an endpoint across the origin keeps both parts in order", isDeepStrictEqual(moved.parts, [{ start: 304, end: 320 }, { start: 19, end: 29 }]), JSON.stringify(moved));
      const ringBefore = ringMade ? await s.exec(summary) : null;
      await s.exec("window.__strandivo.command('save')");
      const ringText = await saved(downloads + 1);
      check(
        "A feature on each strand, a primer and a source across the origin are saved as joins in order",
        joined(ringText) === 4 && ringText.includes("complement(join(301..366,1..4))") && !/\b301\.\.4\b/.test(ringText),
        ringText.slice(0, 120)
      );
      // Linear, in the Info tab, opens the circle at its origin: what crossed it is in two parts.
      await s.exec("window.__strandivo.setView('info')");
      await s.waitFor("document.querySelector('[aria-label=\"Topology\"]')", 5000);
      await s.click("//div[@aria-label='Topology']//button[normalize-space()='Linear']");
      const madeLinear = await s.waitFor("window.__strandivo.store.data.circular === false", 5000);
      const ringLinear = madeLinear ? await s.exec(summary) : null;
      check("Making the circle linear names the primer it left out and offers Undo", ringLinear?.primers.length === 0 && await s.waitFor("Array.from(document.querySelectorAll('.ps-toast:not(.ps-toast-out)')).some(t => t.textContent.includes('Primer across-F was left out because its site crosses the origin') && t.querySelector('.ps-toast-action')?.textContent === 'Undo')", 2000));
      const halves = JSON.stringify([[300, 365], [0, 3]]);
      check(
        "Linear keeps a feature or source across the origin as ordered parts, with all its bases",
        ringLinear?.length === 366 && [...ringLinear.features.slice(0, 2), ringLinear.sources[0]].every(f => JSON.stringify(f.locations?.map(({ start, end }) => [start, end])) === halves && f.bases === acrossBases) && ringLinear.regions?.[0] === regionNote,
        JSON.stringify(ringLinear).slice(0, 300)
      );
      await s.exec("window.__strandivo.command('save')");
      const linearText = await saved(downloads + 2);
      check("Saved linear, they are still joins in order", joined(linearText) === 3 && !/\b301\.\.4\b/.test(linearText), linearText.slice(0, 120));
      // Both files, dropped on Home, open as they were saved.
      await s.exec("window.__strandivo.showHome()");
      await s.execAsync(drop("origin-ring.gb"), ringText);
      const ringReopened = (await s.waitFor("window.__strandivo.tabs().includes('origin-ring.gb') && window.__strandivo.store", 15000)) ? await s.exec(summary) : null;
      check(
        "The file reopens with each on the same bases, and the region's name with its space",
        JSON.stringify(ringReopened) === JSON.stringify(ringBefore) && ringReopened?.regions?.[0] === regionNote && ringReopened.features[0].bases === acrossBases,
        JSON.stringify(ringReopened).slice(0, 300)
      );
      await s.exec("window.__strandivo.showHome()");
      await s.execAsync(drop("origin-ring-linear.gb"), linearText);
      const linearReopened = (await s.waitFor("window.__strandivo.tabs().includes('origin-ring-linear.gb') && window.__strandivo.store", 15000)) ? await s.exec(summary) : null;
      check("The linear file reopens with the same parts and bases", JSON.stringify(linearReopened) === JSON.stringify(ringLinear), JSON.stringify(linearReopened).slice(0, 300));
      await s.exec("window.__strandivo.showHome()");
      const otherForm = ringText.replace("complement(join(301..366,1..4))", "join(complement(1..4),complement(301..366))");
      await s.execAsync(drop("joined-complements.gb"), otherForm);
      const joinedAgain = (await s.waitFor("window.__strandivo.tabs().includes('joined-complements.gb') && window.__strandivo.store", 15000)) ? await s.exec(summary) : null;
      check("Joined complements across the origin open like a complemented join", otherForm !== ringText && !!joinedAgain && JSON.stringify(joinedAgain) === JSON.stringify(ringBefore));
      for (const tab of [first + 3, first + 2, first + 1, first]) {
        await s.exec(`window.__strandivo.showTab(${tab}); window.__strandivo.closeTab();`);
        await s.waitFor(`window.__strandivo.tabs().length === ${tab}`, 5000);
      }
    }

    // --- a gene a digest cuts into keeps its reading frame, and drops its stale translation ---
    // Invented bases: a CDS with one EcoRI site, whose G starts a codon (EcoRI cuts G^AATTC, so
    // the right piece begins two bases into that codon), and a reverse CDS the digest leaves
    // whole. Each has a translation, as a database file brings it. Both tabs are saved, a
    // download here, so that closing them asks nothing.
    {
      const unit = "GCTAACGATTGTCAGGGTCATATTCTGAAA"; // ten codons, no EcoRI site
      const gene = `ATG${unit.repeat(4)}GAATTC${unit.repeat(5)}TAA`; // 282 bases, the site's G its 124th
      const whole = `ATG${unit.repeat(3)}TAA`; // 96 bases
      const revcomp = bases => Array.from(bases, b => "TGCA"["ACGT".indexOf(b)]).reverse().join("");
      const spacer = "CT".repeat(15);
      const cds = (id, start, end, strand) => ({ id, name: id, type: "CDS", start, end, strand, notes: { translation: ["MAAAA"] }, raw: {} });
      const first = await s.exec("return window.__strandivo.tabs().length");
      const downloads = await s.exec("return window.__e2eDownloads.length");
      await s.exec("window.__strandivo.openNew(arguments[0]);", {
        name: "frame-test",
        description: "",
        circular: false,
        sequence: spacer + gene + spacer + revcomp(whole) + spacer,
        features: [cds("gene", 30, 311, 1), cds("control", 342, 437, -1)],
        primers: [],
        sources: []
      });
      await s.waitFor("window.__strandivo.store?.data.name === 'frame-test'", 5000);
      await s.exec("window.__strandivo.command('save')");
      await s.waitFor(`window.__e2eDownloads.length === ${downloads + 1}`, 5000);
      await s.exec("window.__strandivo.command('digest')");
      await s.waitFor("document.querySelector('input[data-enzyme=\"EcoRI\"]')", 5000);
      await s.click("//input[@data-enzyme='EcoRI']");
      await s.waitFor("document.querySelector('tr[data-size=\"314\"] button')", 5000);
      await s.click("//tr[@data-size='314']//button[normalize-space()='Open']");
      const framed = await s.waitFor(`window.__strandivo.tabs().length === ${first + 2} && window.__strandivo.store?.data.sequence.length === 314`, 5000);
      const piece = framed
        ? await s.exec(`
            const s = window.__strandivo.store;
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
      await s.exec("window.__strandivo.command('save')");
      const text = (await s.waitFor(`window.__e2eDownloads.length === ${downloads + 2}`, 5000)) ? await s.execAsync("window.__e2eDownloads.at(-1).blob.text().then(done, e => done(String(e)));") : "";
      const qualifiers = text.match(/\/(?:codon_start|translation)=[^\n]*/g) ?? [];
      check("Saved as GenBank, the piece writes that frame and only the translation that still fits", qualifiers.length === 2 && /^\/codon_start="?3/.test(qualifiers[0]) && qualifiers[1].startsWith("/translation="), qualifiers.join(" ") || text.slice(0, 120));
      for (const tab of [first + 1, first]) {
        await s.exec(`window.__strandivo.showTab(${tab}); window.__strandivo.closeTab();`);
        await s.waitFor(`window.__strandivo.tabs().length === ${tab}`, 5000);
      }
    }

    // --- a site cut at the very end of a linear sequence is no cut, in the outline as in the digest ---
    // Invented bases: BsaI cuts 7 and 11 bases on from the start of its site, so the second of
    // two sites, five bases from the end, has its cuts on the last base. The outline's unique
    // filter counts one cut and keeps the enzyme, and the Digest dialog gives the two fragments
    // that cut makes. Saved first, a download here, so that closing the tab asks nothing.
    {
      const first = await s.exec("return window.__strandivo.tabs().length");
      const downloads = await s.exec("return window.__e2eDownloads.length");
      const bases = "AT".repeat(30);
      await s.exec("window.__strandivo.openNew(arguments[0]);", {
        name: "end-test",
        description: "",
        circular: false,
        sequence: `${bases}GGTCTC${bases}GGTCTCAAAAA`,
        features: [],
        primers: [],
        sources: []
      });
      await s.waitFor("window.__strandivo.store?.data.name === 'end-test'", 5000);
      await s.exec("window.__strandivo.command('save')");
      await s.waitFor(`window.__e2eDownloads.length === ${downloads + 1}`, 5000);
      const chip = await s.waitFor("document.querySelector('.sv-enzyme-chip[data-id=\"BsaI@60\"]')", 5000);
      const title = chip ? await s.exec("return document.querySelector('.sv-enzyme-chip[data-id=\"BsaI@60\"]').title") : "";
      check("A site whose cuts fall at the end of a linear sequence isn't counted, so BsaI stays a unique cutter in the outline", chip && title.includes("2 sites · 1 predicted cut"), title);
      await s.exec("window.__strandivo.command('digest')");
      await s.waitFor("document.querySelector('input[data-enzyme=\"BsaI\"]')", 5000);
      await s.click("//input[@data-enzyme='BsaI']");
      const sizes = (await s.waitFor("document.querySelectorAll('.sv-dialog .sv-digest-table tr[data-size]').length === 2", 5000))
        ? await s.exec("return Array.from(document.querySelectorAll('.sv-dialog .sv-digest-table tr[data-size]')).map(r => r.dataset.size)")
        : [];
      check("The Digest dialog gives the same one cut, as two fragments", JSON.stringify(sizes) === '["70","67"]', JSON.stringify(sizes));
      await s.exec(`window.__strandivo.showTab(${first}); window.__strandivo.closeTab();`);
      await s.waitFor(`window.__strandivo.tabs().length === ${first}`, 5000);
    }

    // --- printable PCR plan: preview, collapsed mix, edited cycling step, and offline HTML export ---
    await s.exec(`window.__strandivo.showTab(${pcrPlanSourceTab});`);
    await s.exec(`
      const store = window.__strandivo.store;
      const d = store.data;
      const seq = d.sequence.toUpperCase();
      const rc = s => [...s.toUpperCase()].reverse().map(c => ({ A:'T', T:'A', C:'G', G:'C' }[c] || c)).join('');
      const primers = [
        ...d.primers,
        { id: 'web-pcr-f', name: 'WebPCR-F', start: 100, end: 121, strand: 1, bases: 'gcgcgaattc' + seq.slice(100, 122), notes: {}, raw: {} },
        { id: 'web-pcr-r', name: 'WebPCR-R', start: 1400, end: 1421, strand: -1, bases: rc(seq.slice(1400, 1422)), notes: {}, raw: {} }
      ];
      store.apply({ ...d, primers }, 'Add web PCR primers');
    `);
    await s.click("//button[@data-tab='primers']");
    await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'PCR product')]");
    await s.waitFor("document.querySelector(\".sv-dialog select[aria-label='Forward primer']\")", 5000);
    await s.exec(`
      const pick = (label, name) => {
        const sel = document.querySelector(".sv-dialog select[aria-label='" + label + "']");
        const opt = Array.from(sel.options).find(o => o.textContent.includes(name));
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      };
      pick('Forward primer', 'WebPCR-F');
      pick('Reverse primer', 'WebPCR-R');
    `);
    await s.waitFor("document.querySelector('[data-focus=\"print-pcr-plan\"]:not(:disabled)')", 5000);
    // Change mix reactions while open, then collapse; edit cycling step and ladder.
    await s.click("//section[contains(@class,'sv-pcr-mix')]//button[contains(@class,'sv-fold-link')]");
    await s.waitFor("document.querySelector('[data-focus=\"mix-reactions\"]')", 3000);
    await s.exec(`
      const n = document.querySelector('[data-focus="mix-reactions"]');
      n.value = '4';
      n.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await s.click("//section[contains(@class,'sv-pcr-mix')]//button[contains(@class,'sv-fold-link')]");
    await s.waitFor("!document.querySelector('.sv-mix-table')", 3000);
    await s.exec(`
      const t = document.querySelector('[data-focus="program-1:1:temp"]');
      t.value = '62.5';
      t.dispatchEvent(new Event('input', { bubbles: true }));
      const lad = document.querySelector(".sv-dialog select[aria-label='Ladder']");
      lad.value = '100bp';
      lad.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await s.click("//button[@data-focus='print-pcr-plan']");
    check("Print PCR plan… opens a preview over the PCR dialog", await s.waitFor("document.querySelectorAll('.sv-dialog').length === 2 && document.querySelector('.sv-print-stage [data-pcr-sheet]')", 5000));
    const webPrintUi = await s.exec(`
      const printLabel = document.querySelector('[data-focus="plan-print"]')?.textContent?.trim() ?? '';
      const hasDesktopPdf = !!document.querySelector('[data-focus="plan-save-pdf"]');
      const mapBox = document.querySelector('[data-focus="plan-sec-map"]');
      mapBox.checked = false;
      mapBox.dispatchEvent(new Event('change', { bubbles: true }));
      const gelOnlyOk = !document.querySelector('.sv-print-stage .sv-sheet-map-svg') && !!document.querySelector('.sv-print-stage .sv-sheet-gel-svg');
      return { printLabel, hasDesktopPdf, gelOnlyOk };
    `);
    check(
      "Browser preview labels Print / Save as PDF… and lets Product map be omitted while keeping Simulated gel",
      webPrintUi.printLabel === "Print / Save as PDF…" && !webPrintUi.hasDesktopPdf && webPrintUi.gelOnlyOk,
      JSON.stringify(webPrintUi)
    );
    const webBeforeDl = await s.exec("return window.__e2eDownloads.length");
    await s.exec(`
      const title = document.querySelector('[data-focus="plan-title"]');
      title.value = 'Web bench sheet <v1>';
      title.dispatchEvent(new Event('input', { bubbles: true }));
      const notes = document.querySelector('[data-focus="plan-notes"]');
      notes.value = 'First line\\nSecond line with <script>x</script>';
      notes.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await s.click("//button[@data-focus='plan-save-html']");
    const htmlSaved = await s.waitFor(`window.__e2eDownloads.length === ${webBeforeDl + 1}`, 5000);
    const savedHtml = htmlSaved ? await s.execAsync("window.__e2eDownloads.at(-1).blob.text().then(done, e => done(String(e)));") : "";
    const savedBody = savedHtml.split("<body>")[1] ?? "";
    const fullSeq = await s.exec("return window.__strandivo.store.data.sequence;");
    check(
      "Save HTML… downloads a self-contained bench sheet honoring section toggles, edited program, collapsed mix, escaped multiline notes, and no full template sequence",
      htmlSaved &&
        savedBody.includes("Web bench sheet &lt;v1&gt;") &&
        savedBody.includes("62.5 °C") &&
        savedBody.includes("Edited") &&
        savedBody.includes("4 reactions") &&
        savedBody.includes("100 bp") &&
        savedBody.includes("gcgcgaattc") &&
        !savedBody.includes("sv-sheet-map-svg") &&
        savedBody.includes("sv-sheet-gel-svg") &&
        savedBody.includes("First line\nSecond line with &lt;script&gt;x&lt;/script&gt;") &&
        !savedHtml.includes("<script>x</script>") &&
        !savedHtml.includes(fullSeq) &&
        savedBody.includes('class="sv-sheet-date-blank"') &&
        savedBody.includes('<span class="sv-sheet-head-note">Planning snapshot only') &&
        savedBody.includes('<span class="sv-sheet-head-note">Plan exported') &&
        !savedBody.includes("<footer"),
      savedHtml.slice(0, 260)
    );
    // The page that prints and the saved file are built apart (DOM and a string), so their words are compared:
    // every text, in order, skipping what is hidden.
    const parity = await s.exec(
      `const words = root => {
        const out = [];
        const walk = n => {
          if (n.nodeType === 3) {
            const t = n.textContent.replace(/\\s+/g, ' ').trim();
            if (t) out.push(t);
          } else if (n.nodeType === 1 && !n.hidden && n.tagName !== 'STYLE') n.childNodes.forEach(walk);
        };
        walk(root);
        return out.join(' ');
      };
      const saved = new DOMParser().parseFromString(arguments[0], 'text/html').querySelector('.sv-sheet');
      return { live: words(document.querySelector('.sv-print-sheet .sv-sheet')), saved: saved ? words(saved) : '' };`,
      savedHtml
    );
    const firstDiff = [...parity.live].findIndex((c, i) => c !== parity.saved[i]);
    check(
      "The page printed and the saved HTML say the same, word for word",
      parity.live.length > 500 && parity.live === parity.saved,
      `${parity.live.length} vs ${parity.saved.length} characters; live …${parity.live.slice(Math.max(0, firstDiff - 60), firstDiff + 60)}… saved …${parity.saved.slice(Math.max(0, firstDiff - 60), firstDiff + 60)}…`
    );
    // Printed from the preview and from the saved file, on A4 and on US Letter, the plan takes as many pages:
    // the preview's narrow-window layout once stacked the columns on A4 paper only.
    const papers = { a4: [21, 29.7], letter: [21.59, 27.94] };
    const livePages = {};
    for (const [name, [w, h]] of Object.entries(papers)) livePages[name] = await s.printedPages(w, h);
    const appTab = await s.window();
    const blobUrl = await s.exec("return URL.createObjectURL(new Blob([arguments[0]], { type: 'text/html' }));", savedHtml);
    await s.newTab();
    await s.go(blobUrl);
    await s.waitFor("document.querySelector('.sv-sheet')", 5000);
    const savedPages = {};
    for (const [name, [w, h]] of Object.entries(papers)) savedPages[name] = await s.printedPages(w, h);
    await s.closeTab(appTab);
    await s.exec("URL.revokeObjectURL(arguments[0]);", blobUrl);
    check(
      "The plan prints on as many A4 and US Letter pages from the preview as from the saved file",
      livePages.a4 >= 1 && livePages.letter >= 1 && livePages.a4 === savedPages.a4 && livePages.letter === savedPages.letter,
      JSON.stringify({ livePages, savedPages })
    );
    await s.shot("10-pcr-print-preview");
    await s.click("//button[@data-focus='plan-cancel']");
    await s.waitFor("document.querySelectorAll('.sv-dialog').length === 1", 3000);
    await s.click("//button[@data-focus='show-on-map']");
    await s.waitFor("!document.querySelector('.sv-dialog')", 3000);

    {
      // NlaIII is in My enzymes for this step only: ticked here and unticked at its end.
      const tickNlaIII = async () => {
        await s.click("//button[@aria-label='Enzyme library']");
        await s.click("//button[normalize-space()='My enzymes']");
        await s.waitFor("document.querySelector('[aria-label=\"Search My enzymes\"]')", 5000);
        await s.exec(`
          const all = document.querySelector('.sv-personal-enzyme-box-all .sv-personal-enzyme-title');
          if (all.getAttribute('aria-expanded') === 'false') all.click();
          const search = document.querySelector('[aria-label="Search My enzymes"]');
          search.value = 'NlaIII';
          search.dispatchEvent(new Event('input'));
        `);
        await s.click("//*[contains(@class,'sv-personal-enzyme-box-all')]//input[@data-personal-enzyme='NlaIII']");
      };
      await tickNlaIII();
      await s.waitFor("document.querySelector('.sv-personal-enzyme-box-selected input[data-personal-enzyme=\"NlaIII\"]')?.checked", 5000);
      await s.click("//button[@aria-label='Close' and contains(@class,'sv-panel-close')]");

      const pad = "ACGT".repeat(25);
      const sequence = pad + "CATGCATG" + pad + "CATG" + pad;
      const reverse = Array.from(sequence.slice(250, 270), base => "TGCA"["ACGT".indexOf(base)]).reverse().join("");
      const primers = [
        { id: "gel-f", name: "F", bases: sequence.slice(150, 170), start: 150, end: 169, strand: 1, notes: {}, raw: {} },
        { id: "gel-r", name: "R", bases: reverse, start: 250, end: 269, strand: -1, notes: {}, raw: {} }
      ];
      await s.exec("window.__strandivo.openNew(arguments[0]);", { name: "Withheld digest", sequence, circular: true, description: "", features: [], sources: [], primers });
      await s.waitFor("window.__strandivo.store?.data.name === 'Withheld digest'", 5000);
      await s.exec("window.__strandivo.setView('primers');");
      await s.click("//*[contains(@class,'sv-primers-head')]//button[contains(., 'PCR product')]");
      await s.waitFor("document.querySelector('.sv-dialog select[aria-label=\"Forward primer\"]')", 5000);
      await enzymeChoice("Forward primer", "p:gel-f");
      await enzymeChoice("Reverse primer", "p:gel-r");
      await s.waitFor("document.querySelector('[aria-label=\"Product enzyme list\"]')", 5000);
      await enzymeChoice("Product enzyme list", "personal");
      await s.waitFor("document.querySelector('[aria-label=\"Product enzyme list\"] [data-value=\"personal\"][aria-checked=\"true\"]')", 5000);
      await enzymeChoice("Product cut-site filter", "all");
      await s.waitFor("document.querySelector('[aria-label=\"Suggested digest\"]')?.value === 'NlaIII'", 5000);
      const notice = JSON.stringify("The template's NlaIII digest isn't shown. The cuts overlap on the two strands, so their fragments can’t be simulated.");
      check("The PCR gel explains why the cut template lane is missing", await s.waitFor(`document.querySelector('.sv-pcr-lanes [role="status"]:not([hidden])')?.textContent === ${notice}`, 5000));
      await s.click("//button[@data-focus='print-pcr-plan']");
      check("The notice appears beside the gel in the preview and print copy", await s.waitFor(`Array.from(document.querySelectorAll(':is(.sv-print-stage, .sv-print-sheet) .sv-sheet-note')).filter(note => note.textContent === ${notice}).length === 2`, 5000));
      await s.click("//input[@data-focus='plan-sec-gel']");
      check("Leaving the gel out moves the notice to Warnings & notes", await s.waitFor(`Array.from(document.querySelectorAll('.sv-print-stage .sv-sheet-warnings li')).some(note => note.textContent === ${notice}) && !document.querySelector('.sv-print-stage .sv-sheet-gel-svg')`, 5000));
      await s.click("//button[@data-focus='plan-cancel']");
      const beforeImage = await s.exec("return window.__e2eDownloads.length;");
      await s.click("//button[@data-focus='gel-svg']");
      const imageSaved = await s.waitFor(`window.__e2eDownloads.length === ${beforeImage + 1}`, 5000);
      const gelLabels = imageSaved ? await s.execAsync(`
        window.__e2eDownloads.at(-1).blob.text().then(text => {
          const svg = new DOMParser().parseFromString(text, 'image/svg+xml');
          done(Array.from(svg.querySelectorAll('text'), label => label.textContent));
        }, error => done(String(error)));
      `) : [];
      check("An exported PCR gel gives the template notice below the lane key", Array.isArray(gelLabels) && gelLabels.at(-1) === JSON.parse(notice) && gelLabels.some(label => label.startsWith("Product, NlaIII · ")) && !gelLabels.some(label => label.startsWith("Template, NlaIII · ")), JSON.stringify(gelLabels));
      await s.click("//button[@data-focus='show-on-map']");
      await s.exec("window.__strandivo.closeTab();");
      await s.click("//button[normalize-space()=\"Don't Save\"]");
      await s.waitFor("window.__strandivo.store?.data.name !== 'Withheld digest'", 5000);
      await tickNlaIII();
      // My selected enzymes hides its emptied list without redrawing it, so the saved list is read instead.
      check("Unticking NlaIII takes it out of My enzymes again", await s.waitFor("document.querySelector('.sv-personal-enzyme-tools [role=status]')?.textContent === 'Saved' && document.querySelector('.sv-personal-enzyme-box-all input[data-personal-enzyme=\"NlaIII\"]')?.checked === false && !JSON.parse(localStorage.getItem('strandivo.data.personal-enzymes')).enzymes.includes('NlaIII')", 5000));
      await s.click("//button[@aria-label='Close' and contains(@class,'sv-panel-close')]");
    }

    // --- the protein schematic's selection and exported images ---
    await s.exec("window.__strandivo.showHome()");
    await s.execAsync(drop("protein-regions.gb", "/testdata/library/protein-regions.gb"));
    await s.click("//*[contains(@class,'sv-outline-regions')]/button[span[normalize-space()='CDR1']]");
    const regionIndex = name => s.exec(`
      return Array.from(document.querySelectorAll('.sv-outline-regions [data-region]'))
        .find(row => row.querySelector('.sv-list-name').textContent === arguments[0]).dataset.region;
    `, name);
    const firstRegion = await regionIndex("CDR1");
    const secondRegion = await regionIndex("CDR2");
    await s.click("//*[contains(@class,'sv-inspector')]//button[normalize-space()='Details & schematic…']");
    const regionBlock = index => `//*[local-name()='rect' and @data-region='${index}' and contains(@class,'sv-figure-pick')]`;
    const selectedBlock = index => `document.querySelector('.sv-figure rect[data-region="${index}"].sv-selected')`;
    check("The schematic opens with the selected region highlighted", await s.waitFor(selectedBlock(firstRegion), 3000));
    await s.click(regionBlock(firstRegion));
    check("Clicking the highlighted region again selects the whole CDS", await s.exec(`
      const { data, selection } = window.__strandivo.store;
      const { focus, range } = selection;
      const cds = data.features.find(f => f.id === focus?.id);
      const edit = Array.from(document.querySelectorAll('.sv-dialog-foot button')).find(b => b.textContent === 'Edit region…');
      return cds?.name === 'Nanobody' && focus.region === undefined && range?.start === cds.start && range.end === cds.end &&
        !document.querySelector('.sv-figure .sv-selected') && edit?.disabled;
    `));
    check("The whole CDS also offers the schematic in the inspector", await s.waitFor(
      "document.querySelector('.sv-inspector [data-section=protein] .sv-link')?.textContent === 'Details & schematic…'", 3000));
    await s.click(regionBlock(secondRegion));
    check("Another region can still be selected from the schematic", await s.waitFor(`${selectedBlock(secondRegion)} && window.__strandivo.store.selection.focus?.region === ${secondRegion}`, 3000));

    for (const transparent of [false, true]) {
      // In the dialog: the map's Export image menu, behind it, has the same controls.
      if (transparent) await s.click("//*[contains(@class,'sv-dialog')]//label[normalize-space()='Transparent background']/input");
      const before = await s.exec("return window.__e2eDownloads.length");
      await s.click("//*[contains(@class,'sv-dialog')]//button[normalize-space()='Save as PNG…']");
      await s.click("//*[contains(@class,'sv-dialog')]//button[normalize-space()='Save as SVG…']");
      const saved = await s.waitFor(`window.__e2eDownloads.length === ${before + 2}`, 5000);
      const files = saved ? await s.execAsync(`
        (async () => {
          const [png, svg] = window.__e2eDownloads.slice(-2);
          const image = await createImageBitmap(png.blob.slice(0, png.blob.size, 'image/png'));
          const g = document.createElement('canvas').getContext('2d');
          g.drawImage(image, 0, 0);
          image.close();
          const xml = new DOMParser().parseFromString(await svg.blob.text(), 'image/svg+xml');
          return { pixel: Array.from(g.getImageData(0, 0, 1, 1).data), white: xml.querySelector('svg > rect[width="100%"]')?.getAttribute('fill') ?? null,
            labels: Array.from(xml.querySelectorAll('text'), label => label.textContent) };
        })().then(done, e => done(String(e)));`) : null;
      check(`The schematic exports PNG and SVG with ${transparent ? 'a transparent' : 'a white'} background`,
        files?.pixel?.join() === (transparent ? '0,0,0,0' : '255,255,255,255') && files.white === (transparent ? null : '#ffffff') && files.labels.includes('CDR1'), JSON.stringify(files));
    }

    // Reports arrive a moment after what they report.
    await sleep(1000);
    check("Nothing the page did broke its Content Security Policy", violations.length === 0, violations.slice(0, 5).join("; "));
  } catch (e) {
    check("The browser check ran to the end", false, e?.stack || e);
    await s?.shot("99-crash").catch(() => {});
  } finally {
    await s?.end();
    driver.kill();
    server.close();
  }

  writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ checks, date: new Date().toISOString() }, null, 2));
  const failed = checks.filter(c => !c.ok);
  const lines = checks.map(c => `${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  writeFileSync(path.join(outDir, "report.md"), `# Browser version report\n\n${lines.join("\n")}\n`);
  const enc = t => t.replace(/%/g, "%25").replace(/\r/g, "").replace(/\n/g, "%0A");
  console.log(`::${failed.length ? "error" : "notice"} title=Browser version: ${checks.length - failed.length}/${checks.length} checks passed::${enc(lines.join("\n"))}`);
  process.exit(failed.length ? 1 : 0);
}

// Last, so everything above is defined when it runs.
const args = process.argv.slice(2);
if (!existsSync(path.join(dist, "index.html"))) {
  console.error("No web build in dist-web: run `npm run build:web` first.");
  process.exit(2);
}
if (args[0] === "--serve") {
  const port = Number(args[1] ?? 4173);
  await serve(port);
  console.log(`Serving the web build at http://127.0.0.1:${port}/ (a file: ?open=/testdata/e2e/pUC19-annotated.gb)`);
} else {
  await main(args[0] ?? path.join("e2e-out", "web"));
}
