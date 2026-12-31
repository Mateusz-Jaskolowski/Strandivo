// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Pure classification and routing for files dropped onto an open document.

import { parseFastq } from "./fastq.ts";
import { extension, isTraceFile, TEXT_READ_EXTENSIONS } from "./files.ts";
import { CHECK_EXTENSION } from "./readCheck.ts";

/** Text read extensions that always go straight to Reads on drop (excludes `.txt`). */
const UNAMBIGUOUS_TEXT_READ_EXTENSIONS = TEXT_READ_EXTENSIONS.filter(ext => ext !== "txt");

const IUPAC_DNA = /^[ACGTUNRYKMSWBDHV]+$/i;
/** TeselaGen's GenBank parser treats 10+ leading whitespace chars as a continuation line, never a keyword. */
function genbankKeyword(line: string): string {
  if (/^\s{10}/.test(line)) return "";
  const trimmed = line.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/") && trimmed.includes("=")) return trimmed.split("=", 1)[0];
  return trimmed.split(/\s+/, 1)[0];
}

export type DropFileKind = "read" | "txt" | "check" | "other";
export type TxtDropContent = "both" | "read" | "unsupported";
export type TxtDropChoice = "open-sequence" | "add-reads" | "cancel";

export interface DropEntry<T> {
  item: T;
  name: string;
  /** Classification of a `.txt` file's contents; omitted for non-`.txt` files. */
  txtContent?: TxtDropContent;
}

export interface DocumentDropPlan<T> {
  cancelled: boolean;
  /**
   * `.svcheck` files in input order when reads are also being added. Any check targeting
   * the current document must run before `reads` so `openCheck` doesn't wipe the new reads.
   */
  currentChecksFirst: T[];
  /** Read files to add to the current document, in input order. */
  reads: T[];
  /** Sequences and `.svcheck` files to open in tabs, in input order. */
  open: T[];
  /** Unsupported `.txt` files that should report an error instead of creating bogus reads. */
  rejected: T[];
}

export const isTxtDrop = (name: string) => extension(name) === "txt";

/** Classifies a dropped file by its filename extension (case-insensitive). */
export function classifyDropFile(name: string): DropFileKind {
  const ext = extension(name);
  if (ext === "txt") return "txt";
  if (ext === CHECK_EXTENSION) return "check";
  if (isTraceFile(name) || UNAMBIGUOUS_TEXT_READ_EXTENSIONS.includes(ext)) return "read";
  return "other";
}

/**
 * Classifies a dropped `.txt` file's contents:
 * - `"both"`: GenBank, FASTA (single or multi-record), or plain IUPAC nucleotide sequence
 *   (with optional whitespace, digits or `-` gaps) — can sensibly open either as a sequence
 *   or as sequencing read(s).
 * - `"read"`: valid FASTQ stored with a `.txt` extension — genuine read-only input.
 * - `"unsupported"`: empty, gzipped, binary, protein FASTA, prose or malformed text.
 */
export function classifyTxtContent(bytes: Uint8Array): TxtDropContent {
  if (!bytes.length) return "unsupported";
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return "unsupported";
  // Reject binary data (NUL byte in leading chunk).
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return "unsupported";
  }
  const raw = new TextDecoder().decode(bytes);
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const trimmed = text.trim();
  if (!trimmed) return "unsupported";

  // GenBank (single or multi-record) stored with a `.txt` extension: validate every record.
  if (/^LOCUS\s+/.test(trimmed)) {
    const lines = text.split(/\r?\n/);
    let i = 0;
    let records = 0;
    while (i < lines.length) {
      while (i < lines.length && !lines[i].trim()) i++;
      if (i >= lines.length) break;
      const locusLine = lines[i];
      if (genbankKeyword(locusLine) !== "LOCUS") return "unsupported";
      const tokens = locusLine.trim().split(/\s+/);
      if (tokens.length < 2) return "unsupported";
      // Check only metadata fields after LOCUS <name> so DNA names like "p-PRT-1" stay valid.
      const meta = tokens.slice(2);
      const isProteinLocus = meta.some((tok, idx) =>
        (tok.toLowerCase() === "aa" && idx > 0 && /^\d+$/.test(meta[idx - 1])) || tok === "PRT"
      );
      if (isProteinLocus) return "unsupported";
      i++;
      let foundOrigin = false;
      let bases = 0;
      let closed = false;
      while (i < lines.length) {
        const line = lines[i++];
        const key = genbankKeyword(line);
        if (key === "//") {
          if (line.trim() !== "//") return "unsupported";
          closed = true;
          break;
        }
        if (!foundOrigin) {
          if (key === "LOCUS") return "unsupported";
          if (key === "ORIGIN") foundOrigin = true;
          continue;
        }
        if (!line.trim()) continue;
        // GenBank sequence lines under ORIGIN are indented; unindented lines switch parser state and are dropped.
        if (!/^\s/.test(line)) return "unsupported";
        const stripped = line.replace(/[\s0-9]/g, "");
        if (!stripped) continue;
        if (!IUPAC_DNA.test(stripped)) return "unsupported";
        bases += stripped.length;
      }
      if (!foundOrigin || bases === 0) return "unsupported";
      records++;
      if (!closed && i < lines.length) return "unsupported";
    }
    return records > 0 ? "both" : "unsupported";
  }

  // FASTA (single or multi-record) stored with a `.txt` extension: every record must have valid DNA bases.
  if (trimmed.startsWith(">")) {
    let inRecord = false;
    let recordBases = 0;
    let records = 0;
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith(";")) continue;
      if (s.startsWith(">")) {
        if (inRecord) {
          if (recordBases === 0) return "unsupported";
          records++;
        }
        inRecord = true;
        recordBases = 0;
        continue;
      }
      if (!inRecord) return "unsupported";
      const stripped = s.replace(/[\s0-9-]/g, "");
      if (!stripped) continue;
      if (!IUPAC_DNA.test(stripped)) return "unsupported";
      recordBases += stripped.length;
    }
    if (!inRecord || recordBases === 0) return "unsupported";
    records++;
    return records > 0 ? "both" : "unsupported";
  }

  // FASTQ stored with a `.txt` extension is genuine read-only input.
  if (trimmed.startsWith("@")) {
    try {
      const reads = parseFastq(text);
      if (reads.length && reads.every(r => r.sequence.length > 0 && IUPAC_DNA.test(r.sequence) && r.qualities.every(q => q >= 0 && q <= 93))) {
        return "read";
      }
    } catch {
      /* fall through to unsupported */
    }
    return "unsupported";
  }

  // Plain nucleotide sequence (optionally with spaces, newlines, base numbers or `-` gaps).
  const stripped = trimmed.replace(/[\s0-9-]/g, "");
  if (!stripped.length) return "unsupported";
  return IUPAC_DNA.test(stripped) ? "both" : "unsupported";
}

/** Whether a dropped `.txt` file can sensibly open either as a sequence or as reads. */
export const canOpenTxtBothWays = (bytes: Uint8Array): boolean => classifyTxtContent(bytes) === "both";

/** Plain message for a dropped `.txt` file rejected as unsupported. */
export function unsupportedTxtMessage(name: string, bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return `${name} is compressed. Unzip it first.`;
  if (!bytes.length || !new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").trim()) return `${name} doesn't contain a sequence.`;
  return `${name} doesn't contain a DNA sequence or sequencing read.`;
}

/**
 * Plans how a batch of files dropped onto an open document is routed once any `.txt`
 * choice has been made. Preserves input order within each destination; cancelling aborts
 * the entire drop.
 */
export function planDocumentDrop<T>(entries: readonly DropEntry<T>[], choice: TxtDropChoice): DocumentDropPlan<T> {
  if (choice === "cancel") {
    return { cancelled: true, currentChecksFirst: [], reads: [], open: [], rejected: [] };
  }
  const reads: T[] = [];
  const open: T[] = [];
  const checks: T[] = [];
  const rejected: T[] = [];
  for (const entry of entries) {
    const kind = classifyDropFile(entry.name);
    if (kind === "read") {
      reads.push(entry.item);
    } else if (kind === "check") {
      checks.push(entry.item);
      open.push(entry.item);
    } else if (kind === "other") {
      open.push(entry.item);
    } else if (entry.txtContent === "both") {
      if (choice === "open-sequence") open.push(entry.item);
      else reads.push(entry.item);
    } else if (entry.txtContent === "read") {
      reads.push(entry.item);
    } else {
      rejected.push(entry.item);
    }
  }
  return {
    cancelled: false,
    currentChecksFirst: reads.length ? checks : [],
    reads,
    open,
    rejected
  };
}
