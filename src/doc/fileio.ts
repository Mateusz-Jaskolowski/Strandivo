// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Reading and writing sequence files with TeselaGen's parsers.

import { anyToJson, jsonToFasta, jsonToGenbank } from "@teselagen/bio-parsers";
import { topStrandSequence } from "../lib/seqdata.ts";
import { parseFastq } from "../lib/fastq.ts";
import { Buffer as PolyfillBuffer } from "buffer/index.js";
import { compactChromatogram } from "../lib/chromatogram.ts";
import { basename, extension, stripExtension } from "../lib/files.ts";
import { snapgenePrimers, snapgeneSegmentGaps } from "../lib/snapgene.ts";
import { fixQualifiers, formatQualifier, normalizeJoinedComplements, readFeatureTables } from "../lib/genbankQualifiers.ts";
import type { SaveFormat } from "../lib/files.ts";
import type { Chromatogram } from "../lib/types.ts";

export interface ParsedFile {
  sequences: any[];
  warnings: string[];
}

const binaryFile = /\.(dna|prot|ab1|abi|geneious)$/i;

/**
 * Outside GenBank the parsers read a File in the app. Under Node (tests) there is no FileReader, so
 * text formats go in as a string and binary ones as the browser `buffer` package's Buffer,
 * the only kind the parsers' binary readers recognise.
 */
function toFile(bytes: Uint8Array, name: string): File | Uint8Array | string {
  // Copy into a fresh ArrayBuffer so the File owns its data.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  if (typeof FileReader !== "undefined") return new File([copy.buffer], name);
  if (binaryFile.test(name)) return PolyfillBuffer.from(copy.buffer);
  return new TextDecoder().decode(copy);
}

/** Parses any supported sequence file. Throws with a readable message if nothing could be read. */
export async function parseSequenceFile(bytes: Uint8Array, path: string): Promise<ParsedFile> {
  const name = basename(path);
  const rawText = binaryFile.test(name) ? "" : new TextDecoder().decode(bytes);
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const trimmedStart = text.trimStart();
  const genbank = /^LOCUS\b/.test(trimmedStart) ? normalizeJoinedComplements(text) : null;
  const fasta = !genbank && trimmedStart.startsWith(">") ? trimmedStart : null;
  const results = await anyToJson(genbank ?? fasta ?? toFile(bytes, name), { fileName: name, acceptParts: true });
  const ok = (results || []).filter(r => r && r.success && r.parsedSequence);
  const warnings = (results || []).flatMap(r => r?.messages || []).filter(m => !/^Parsed using/i.test(m));
  if (!ok.length) {
    throw new Error(warnings.length ? warnings.join("\n") : `Couldn't read ${name}. Is it a sequence file?`);
  }
  const sequences = ok.map(r => {
    const s = r.parsedSequence;
    if (!s.name || s.name === "Untitled Sequence") s.name = stripExtension(name);
    if (typeof s.description === "string") s.description = htmlToText(s.description);
    return s;
  });
  // The generic parser misreads quotes and wrapped lines in GenBank qualifier values.
  if (genbank) {
    const tables = readFeatureTables(genbank);
    if (tables.length === sequences.length) sequences.forEach((s, i) => fixQualifiers([listOf(s.features), listOf(s.primers), listOf(s.parts)], tables[i], !s.circular));
  }
  // The generic parser skips primers stored in SnapGene files.
  if (extension(path) === "dna" && sequences.length === 1) {
    const primers = snapgenePrimers(bytes).map(p => ({
      name: p.name,
      type: "primer_bind",
      start: p.start,
      end: p.end,
      forward: p.forward,
      strand: p.forward ? 1 : -1,
      bases: p.bases,
      primerBindsOn: "3prime",
      notes: p.description ? { note: [p.description] } : {}
    }));
    if (primers.length) {
      const existing = Array.isArray(sequences[0].primers) ? sequences[0].primers : Object.values(sequences[0].primers || {});
      sequences[0].primers = [...existing, ...primers];
    }
    // It also keeps a feature's gaps (introns) as parts of it: drop them.
    const gaps = snapgeneSegmentGaps(bytes);
    const features: any[] = Array.isArray(sequences[0].features) ? sequences[0].features : Object.values(sequences[0].features || {});
    if (gaps.length === features.length) {
      features.forEach((f, i) => {
        const gap = gaps[i];
        if (!Array.isArray(f.locations) || f.locations.length !== gap.length || !gap.some(Boolean)) return;
        const kept = f.locations.filter((_: unknown, k: number) => !gap[k]);
        if (!kept.length) return;
        if (kept.length > 1) f.locations = kept;
        else delete f.locations;
        f.start = kept[0].start;
        f.end = kept[kept.length - 1].end;
      });
    }
  }
  return { sequences, warnings: [...new Set(warnings.map(importWarning).filter(Boolean))] };
}

/** The parser reports the already corrected, zero-based end as though it were the bad
 * value in the file. Only the final, one-based position is safe to show. */
function importWarning(message: string): string {
  const text = message.trim();
  const correction = /^Invalid feature (start|end):\s*\S+ detected for (.+) and set to (\d+)$/.exec(text);
  if (!correction) return text;
  const [, edge, name, position] = correction;
  return `The ${edge} of “${name}” was out of range and was set to position ${Number(position).toLocaleString("en-US")}.`;
}

const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);

export function serialize(seq: any, format: SaveFormat): string {
  if (format === "fasta") {
    const { fragmentEnds, ...data } = seq;
    return jsonToFasta(fragmentEnds ? { ...data, sequence: topStrandSequence(data.sequence, fragmentEnds) } : data);
  }
  // The writer wraps qualifier values mid-word and doesn't double their quotes, so it is
  // handed a short stand-in for each value, which `formatQualifier` then writes.
  const values: string[] = [];
  let mark = "SVQ";
  const all = JSON.stringify(seq);
  while (all.includes(mark)) mark += "Q";
  const stand = (f: any) => {
    if (!f?.notes || typeof f.notes !== "object" || Array.isArray(f.notes)) return f;
    const notes: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(f.notes)) {
      notes[k] = Array.isArray(v) && k.length <= 40 && k !== "color" && k !== "labelColor"
        ? v.map(x => (typeof x === "string" ? `${mark}${values.push(x) - 1}${mark}` : x))
        : v;
    }
    return { ...f, notes };
  };
  const swapped = { ...seq, features: listOf(seq.features).map(stand), primers: listOf(seq.primers).map(stand) };
  // By default the writer deletes web addresses from notes and the definition.
  // On an internal error `jsonToGenbank` returns `false` instead of throwing.
  const text: unknown = jsonToGenbank(swapped, { doNotMangleOrStripUrls: true });
  if (typeof text !== "string") throw new Error("Couldn't format the sequence as GenBank.");
  const line = new RegExp(`^ {21}/([^\\s=]+)="${mark}(\\d+)${mark}"(\\r?)$`, "gm");
  const out = text.replace(line, (_, name: string, i: string, cr: string) => formatQualifier(name, values[Number(i)]).join(`${cr}\n`) + cr);
  // A stand-in the writer wrapped (a very long name) would be lost: write as it did.
  if (!out.includes(mark)) return out;
  const plain: unknown = jsonToGenbank(seq, { doNotMangleOrStripUrls: true });
  if (typeof plain !== "string") throw new Error("Couldn't format the sequence as GenBank.");
  return plain;
}

export interface ReadFileData {
  name: string;
  sequence: string;
  chromatogram: Chromatogram | null;
  /** Phred scores, from a FASTQ file. */
  qualities?: number[];
}

/**
 * More reads than this in a FASTQ file are a run's raw reads, which the app doesn't
 * assemble: providers send a plasmid's finished sequence next to them.
 */
const MAX_FASTQ_READS = 200;

/** Reads a sequencing result: an .ab1 trace, FASTQ, GenBank, or a plain/FASTA text file. */
export async function parseReadFile(bytes: Uint8Array, path: string): Promise<ReadFileData[]> {
  const name = basename(path);
  const ext = extension(path);
  const stem = stripExtension(name);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) throw new Error(`${name} is compressed. Unzip it first.`);
  if (ext === "ab1" || ext === "abi" || ext === "ab!") {
    const results = await anyToJson(toFile(bytes, name), { fileName: name.replace(/\.(abi|ab!)$/i, ".ab1") });
    const r = results?.[0];
    if (!r?.success || !r.parsedSequence?.chromatogramData) throw new Error(`Couldn't read the trace in ${name}.`);
    return [{ name: stem, sequence: r.parsedSequence.sequence, chromatogram: compactChromatogram(r.parsedSequence.chromatogramData) }];
  }
  const raw = new TextDecoder().decode(bytes);
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const trimmed = text.trimStart();
  if (ext === "fastq" || ext === "fq") {
    const reads = parseFastq(text);
    if (reads.length > MAX_FASTQ_READS) throw new Error(`${name} has ${reads.length.toLocaleString("en-US")} reads, so it looks like raw reads. Add the plasmid's assembled sequence instead.`);
    return reads.map(r => ({ name: reads.length === 1 ? stem : r.name, sequence: r.sequence, qualities: r.qualities, chromatogram: null }));
  }
  if (trimmed.startsWith("@")) {
    let reads: ReturnType<typeof parseFastq> | null = null;
    try {
      const parsed = parseFastq(text);
      if (parsed.length) reads = parsed;
    } catch {
      reads = null;
    }
    if (reads) {
      if (reads.length > MAX_FASTQ_READS) throw new Error(`${name} has ${reads.length.toLocaleString("en-US")} reads, so it looks like raw reads. Add the plasmid's assembled sequence instead.`);
      return reads.map(r => ({ name: reads.length === 1 ? stem : r.name, sequence: r.sequence, qualities: r.qualities, chromatogram: null }));
    }
  }
  if (trimmed.startsWith("LOCUS")) {
    const { sequences } = await parseSequenceFile(bytes, path);
    return sequences.map(s => ({ name: sequences.length === 1 ? stem : s.name || stem, sequence: String(s.sequence ?? ""), chromatogram: null }));
  }
  if (trimmed.startsWith(">")) {
    const out: ReadFileData[] = [];
    let current: ReadFileData | null = null;
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith(";")) continue;
      if (s.startsWith(">")) {
        current = { name: s.slice(1).trim() || stem, sequence: "", chromatogram: null };
        out.push(current);
      } else if (current) {
        current.sequence += s.replace(/[^A-Za-z]/g, "");
      }
    }
    const kept = out.filter(r => r.sequence.length);
    if (!kept.length) throw new Error(`${name} doesn't contain a sequence.`);
    return kept;
  }
  const seq = text.replace(/[^A-Za-z]/g, "");
  if (!seq.length) throw new Error(`${name} doesn't contain a sequence.`);
  return [{ name: stem, sequence: seq, chromatogram: null }];
}

/** SnapGene stores descriptions as simple HTML; keep the text. */
export function htmlToText(value: string): string {
  if (!/[<&]/.test(value)) return value;
  if (typeof DOMParser === "undefined") return value.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").trim();
  const doc = new DOMParser().parseFromString(value.replace(/<br\s*\/?>/gi, "\n"), "text/html");
  return (doc.body.textContent || "").trim();
}
