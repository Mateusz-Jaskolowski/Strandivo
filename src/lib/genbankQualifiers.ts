// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Qualifier values in GenBank files, read and written as the format has them. The generic
// parser cuts a value at its first quote (GenBank writes a quote in a value as ""), drops
// quotes and backslashes on later lines and joins wrapped lines with no space, so "onto" at
// the end of a line and "another" on the next came in as "ontoanother". Its writer
// wraps mid-word and writes quotes as they are, which ends the value early for any reader.
// `fixQualifiers` puts right what it read, `formatQualifier` writes a value.

/** One feature in a file's FEATURES table: its key, location and qualifiers in order. */
export interface FileFeature {
  key: string;
  location: string;
  qualifiers: [string, string][];
}

const WIDTH = 79;
const INDENT = 21;

/**
 * A join of individually complemented parts is written in reading order. The model
 * complements the whole join, so reverse the parts once. Do this before the parser
 * sorts linear parts or folds adjacent ranges across a circular record's origin.
 * Leave mixed strands, remote references and other location operators alone.
 */
export function normalizeJoinedComplements(text: string): string {
  if (!/join\(\s*complement\(/.test(text)) return text;
  const lines = text.split(/\r\n|\r|\n/);
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) inTable = /^FEATURES\b/.test(lines[i]);
    if (!inTable) continue;
    const row = /^( {1,20}\S+\s+)(join\(.*)$/.exec(lines[i]);
    if (!row) continue;
    let end = i;
    while (/^ {21}\s*[^/\s]/.test(lines[end + 1] ?? "")) end++;
    const location = (row[2] + lines.slice(i + 1, end + 1).join("")).replace(/\s/g, "");
    if (!location.endsWith(")")) continue;
    const parts = location.slice(5, -1).split(",").map(p => /^complement\(([<>]?\d+(?:\.\.[<>]?\d+)?)\)$/.exec(p)?.[1]);
    if (parts.length < 2 || parts.some(p => !p)) continue;
    lines[i] = row[1] + "complement(join(" + parts.reverse().join(",") + "))";
    for (let j = i + 1; j <= end; j++) lines[j] = "";
    i = end;
  }
  return lines.join("\n");
}

/** Values with no spaces, which wrap mid-way and join with nothing between their lines. */
const unspaced = (name: string) => name === "translation" || name.startsWith("strandivo_");

/**
 * Each record's features, in the order the file lists them.
 *
 * Wrapped lines of a value join with a space, as GenBank wraps at spaces. Strandivo up to
 * 0.4.0-rc.1, like other users of the same generic writer, cut values at 79 columns
 * wherever that fell, mid-word too, so those values join with nothing between their lines.
 * Such a file is known by its labels and its wrapped values (`writtenByOldWriter`); the
 * app's own writer never leaves a value like those (`formatQualifier`).
 */
export function readFeatureTables(text: string): FileFeature[][] {
  const records: FileFeature[][] = [];
  let features: FileFeature[] | null = null;
  // Each wrapped value, joined as if cut, and whether its lines say it was; features whose
  // first qualifier is a quoted value.
  let wrapped: { qualifier: [string, string]; joined: string; cut: boolean }[] = [];
  let quotedFirst = new Set<FileFeature>();
  let open: { name: string; parts: string[]; widths: number[]; feature: FileFeature } | null = null;
  // Adds a line's part of a quoted value; true once its closing quote is reached.
  const take = (s: string, width: number) => {
    open!.widths.push(width);
    let out = "";
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '"') out += s[i];
      else if (s[i + 1] === '"') out += s[i++];
      else {
        open!.parts.push(out);
        return true;
      }
    }
    open!.parts.push(out);
    return false;
  };
  const close = () => {
    const { name, parts, widths, feature } = open!;
    const qualifier: [string, string] = [name, unspaced(name) ? parts.map(p => p.trim()).join("") : parts.map(p => p.trim()).filter(Boolean).join(" ")];
    if (!feature.qualifiers.length) quotedFirst.add(feature);
    feature.qualifiers.push(qualifier);
    if (parts.length > 1 && !unspaced(name)) wrapped.push({ qualifier, joined: parts.join(""), cut: widths.slice(0, -1).every(w => w === WIDTH) });
    open = null;
  };
  const finish = () => {
    if (open) close();
    if (features) {
      if (writtenByOldWriter(features, quotedFirst, wrapped)) for (const w of wrapped) w.qualifier[1] = w.joined;
      records.push(features);
    }
    features = null;
    wrapped = [];
    quotedFirst = new Set();
  };
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (/^\/\/\s*$/.test(line)) {
      finish();
      continue;
    }
    if (/^FEATURES\b/.test(line)) {
      features = [];
      continue;
    }
    if (!features) continue;
    // A value's lines are taken as written, spaces at either end too, in case it was cut.
    if (open) {
      const rest = /^ {21}/.test(raw) ? raw.slice(INDENT) : raw.trimStart();
      if (take(rest, raw.length)) close();
      continue;
    }
    // A line starting at the margin ends the table (ORIGIN, BASE COUNT, CONTIG).
    if (/^\S/.test(line)) {
      finish();
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const body = line.trimStart();
    if (indent < INDENT && indent > 0) {
      const [key, ...rest] = body.split(/\s+/);
      features.push({ key, location: rest.join(""), qualifiers: [] });
    } else if (body.startsWith("/") && features.length) {
      const feature = features[features.length - 1];
      const eq = body.indexOf("=");
      const name = eq < 0 ? body.slice(1) : body.slice(1, eq);
      const value = eq < 0 ? "" : raw.trimStart().slice(eq + 1);
      if (value.startsWith('"')) {
        open = { name, parts: [], widths: [], feature };
        if (take(value.slice(1), raw.length)) close();
      } else feature.qualifiers.push([name, value.trim()]);
    }
    // Anything else continues the location.
    else if (features.length && !features[features.length - 1].qualifiers.length) features[features.length - 1].location += body;
  }
  finish();
  return records;
}

/**
 * Whether a feature table was written by the generic writer: every feature starts with a
 * quoted /label (NCBI's files have none, SnapGene's put it later and ApE's isn't quoted),
 * and every value it wrapped fills each line but its last to the 79th column, which wrapping
 * at spaces does only by chance.
 */
function writtenByOldWriter(features: FileFeature[], quotedFirst: Set<FileFeature>, wrapped: { cut: boolean }[]): boolean {
  return features.every(f => f.qualifiers[0]?.[0] === "label" && quotedFirst.has(f)) && wrapped.length > 0 && wrapped.every(w => w.cut);
}

/** First and last base of a location as written, 0-based, as the parser gives them. */
function ends(location: string): [number, number] | null {
  const n = location.match(/\d+/g);
  return n ? [Number(n[0]) - 1, Number(n[n.length - 1]) - 1] : null;
}

/**
 * Puts the generic parser's qualifier values right from the file's own table. Its features,
 * primers and parts are each in file order, so each is matched to the next feature in the
 * file with its first and last base; one that matches none is left as it is. A qualifier
 * it took for its own use (a /label for the name) stays out; one it made up from a line
 * starting with "/" inside a value goes. Numbers it read (/codon_start=2) stay numbers.
 */
export function fixQualifiers(lists: unknown[][], table: FileFeature[], linear = false) {
  for (const list of lists) {
    let at = 0;
    for (const item of list as { start?: number; end?: number; locations?: { start: number; end: number }[]; notes?: Record<string, unknown> }[]) {
      const notes = item?.notes;
      if (!notes || typeof notes !== "object" || typeof item.start !== "number" || typeof item.end !== "number") continue;
      let i = at;
      let ordered: typeof item.locations;
      for (; i < table.length; i++) {
        // The parser sorts parts of linear features. Restore an explicitly written order,
        // including a feature that spanned the origin before the sequence was opened up.
        if (linear && item.locations?.length && item.locations.length > 1 && /^((complement\()?join\()/.test(table[i].location)) {
          const parts = [...table[i].location.matchAll(/(\d+)\.\.[<>]?(\d+)|\b(\d+)\b/g)].map(m => ({
            start: Number(m[1] ?? m[3]) - 1, end: Number(m[2] ?? m[3]) - 1
          }));
          const key = (ranges: typeof parts) => ranges.map(r => `${r.start}:${r.end}`).sort().join(",");
          if (key(parts) === key(item.locations)) {
            ordered = parts;
            break;
          }
        }
        const e = ends(table[i].location);
        if (e && e[0] === item.start && e[1] === item.end) break;
      }
      if (i === table.length) continue;
      at = i + 1;
      if (ordered) {
        item.locations = ordered;
        item.start = ordered[0].start;
        item.end = ordered[ordered.length - 1].end;
      }
      const file = table[i].qualifiers;
      for (const k of Object.keys(notes)) {
        if (!file.some(([n]) => n === k)) {
          delete notes[k];
          continue;
        }
        const theirs = Array.isArray(notes[k]) ? (notes[k] as unknown[]) : [notes[k]];
        let ours = file.filter(([n]) => n === k).map(([, v]) => v);
        // A primer's bases, kept in a note, it takes out of the notes.
        if (ours.length !== theirs.length && k === "note") ours = ours.filter(v => !/sequence:/i.test(v));
        if (ours.length !== theirs.length) continue;
        notes[k] = theirs.map((v, j) => (typeof v === "number" && String(v) === ours[j] ? v : ours[j]));
      }
    }
  }
}

/**
 * A value that has no spaces to wrap at, cut into lines of `room` characters. Each line is
 * trimmed when read, and a quote that ends a line closes the value, so a cut never falls
 * beside a space or between the two quotes of an escaped one, as a space there, which a
 * region's name or kind has, would vanish: it moves back to the nearest place that can be
 * cut, which leaves that line a little short. Where there is none within the width (a run
 * of spaces as long as a line) the line runs on to the next one that can, rather than lose
 * any. Every other cut falls where it always did, so older versions read these lines too.
 */
function cutToWidth(text: string, room: number): string[] {
  const blank = (c: string | undefined) => c !== undefined && /\s/.test(c);
  const cuttable = (at: number) => !blank(text[at - 1]) && !blank(text[at]) && !(text[at - 1] === '"' && text[at] === '"');
  const lines: string[] = [];
  let from = 0;
  while (text.length - from > room) {
    let cut = from + room;
    while (cut > from && !cuttable(cut)) cut--;
    if (cut === from) {
      cut = from + room + 1;
      while (cut < text.length && !cuttable(cut)) cut++;
      if (cut >= text.length) break;
    }
    lines.push(text.slice(from, cut));
    from = cut;
  }
  lines.push(text.slice(from));
  return lines;
}

/**
 * A qualifier as GenBank lines: quotes doubled, wrapped at spaces to 79 columns. A word too
 * long for a line keeps to one line rather than be split, and one starting with "/" stays
 * on the line before, so neither reads back as something else. A wrapped line stops short
 * of the 79th column, so the value can't be taken for one the old writer cut
 * (`readFeatureTables`). Translations and the app's own values have no spaces to wrap at
 * and are cut to the width (`cutToWidth`), joined with nothing between their lines.
 */
export function formatQualifier(name: string, value: string): string[] {
  const pad = " ".repeat(INDENT);
  const text = `/${name}="${value.replace(/[\r\n]+/g, " ").replace(/"/g, '""')}"`;
  const room = WIDTH - INDENT;
  if (text.length <= room) return [pad + text];
  if (unspaced(name)) return cutToWidth(text, room).map(line => pad + line);
  const lines: string[] = [];
  const words = text.split(" ");
  let line = words[0];
  for (const w of words.slice(1)) {
    if (line.length + 1 + w.length < room || w.startsWith("/") || !w) line += " " + w;
    else {
      lines.push(pad + line);
      line = w;
    }
  }
  lines.push(pad + line);
  return lines;
}
