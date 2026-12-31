// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Pure classification and routing for files dropped onto an open document.

import { extension, isTraceFile, TEXT_READ_EXTENSIONS } from "./files.ts";
import { CHECK_EXTENSION } from "./readCheck.ts";

/** Text read extensions that always go straight to Reads on drop (excludes `.txt`). */
const UNAMBIGUOUS_TEXT_READ_EXTENSIONS = TEXT_READ_EXTENSIONS.filter(ext => ext !== "txt");

const IUPAC_DNA = /^[ACGTUNRYKMSWBDHV]+$/i;
const CORE_BASE = /[ACGTUN]/i;

export type DropFileKind = "read" | "txt" | "check" | "other";
export type TxtDropChoice = "open-sequence" | "add-reads" | "cancel";

export interface DropEntry<T> {
  item: T;
  name: string;
  /** True only for `.txt` files whose contents can sensibly open either as a sequence or as reads. */
  ambiguousTxt?: boolean;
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
 * Whether a dropped `.txt` file's contents can be opened either as a sequence or as
 * sequencing read(s): non-empty, not gzipped or binary, and formatted as GenBank,
 * FASTA (single or multi-record), or plain nucleotide letters (with optional whitespace
 * and base-position numbers).
 *
 * Empty/whitespace files, compressed/binary data, and non-sequence prose return false so
 * they skip the choice dialog and follow normal handling.
 */
export function canOpenTxtBothWays(bytes: Uint8Array): boolean {
  if (!bytes.length) return false;
  // Gzipped files fail `parseReadFile`.
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return false;
  // Reject binary data (NUL byte in leading chunk).
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return false;
  }
  const raw = new TextDecoder().decode(bytes);
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // GenBank stored with a `.txt` extension.
  if (/^LOCUS\b/.test(trimmed)) {
    const lines = trimmed.split(/\r?\n/);
    const originIdx = lines.findIndex(line => /^\s*ORIGIN\b/.test(line));
    if (originIdx < 0) return false;
    let bases = 0;
    for (let i = originIdx + 1; i < lines.length; i++) {
      if (/^\s*\/\//.test(lines[i])) break;
      const stripped = lines[i].replace(/[\s0-9]/g, "");
      if (!stripped) continue;
      if (!IUPAC_DNA.test(stripped)) return false;
      bases += stripped.length;
    }
    return bases > 0;
  }

  // FASTA (single or multi-record) stored with a `.txt` extension.
  if (trimmed.startsWith(">")) {
    let inRecord = false;
    let recordBases = 0;
    let anyRecord = false;
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith(";")) continue;
      if (s.startsWith(">")) {
        if (inRecord && recordBases > 0) anyRecord = true;
        inRecord = true;
        recordBases = 0;
        continue;
      }
      if (!inRecord) return false;
      const stripped = s.replace(/[\s0-9-]/g, "");
      if (!stripped) continue;
      if (!IUPAC_DNA.test(stripped)) return false;
      recordBases += stripped.length;
    }
    if (inRecord && recordBases > 0) anyRecord = true;
    return anyRecord;
  }

  // Plain nucleotide sequence (optionally with spaces, newlines or base numbers).
  const stripped = trimmed.replace(/[\s0-9]/g, "");
  if (!stripped.length) return false;
  return IUPAC_DNA.test(stripped) && CORE_BASE.test(stripped);
}

/**
 * Plans how a batch of files dropped onto an open document is routed once any `.txt`
 * choice has been made. Preserves input order within each destination; cancelling aborts
 * the entire drop.
 */
export function planDocumentDrop<T>(entries: readonly DropEntry<T>[], choice: TxtDropChoice): DocumentDropPlan<T> {
  if (choice === "cancel") {
    return { cancelled: true, currentChecksFirst: [], reads: [], open: [] };
  }
  const reads: T[] = [];
  const open: T[] = [];
  const checks: T[] = [];
  for (const entry of entries) {
    const kind = classifyDropFile(entry.name);
    if (kind === "read") {
      reads.push(entry.item);
    } else if (kind === "check") {
      checks.push(entry.item);
      open.push(entry.item);
    } else if (kind === "other") {
      open.push(entry.item);
    } else if (entry.ambiguousTxt && choice === "open-sequence") {
      open.push(entry.item);
    } else {
      reads.push(entry.item);
    }
  }
  return {
    cancelled: false,
    currentChecksFirst: reads.length ? checks : [],
    reads,
    open
  };
}
