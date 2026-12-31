// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Pure helpers for duplicating a primer with independent identity and metadata.

import { noteText, withNote } from "./featureNotes.ts";
import type { PrimerSite } from "./primers.ts";
import { newId, type SeqPrimer } from "./seqdata.ts";

export interface DuplicatePrimerDraft {
  name: string;
  bases: string;
  savedSite: PrimerSite;
  note: string;
  color: string | undefined;
}

export interface DuplicatePrimerInput {
  name: string;
  bases: string;
  savedSite: PrimerSite;
  note: string;
  color: string | undefined;
}

function uniqueName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) if (!taken.includes(`${name} ${i}`)) return `${name} ${i}`;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => cloneValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cloneValue(v);
    return out as T;
  }
  return value;
}

function cloneRecord(rec: Record<string, unknown> | undefined): Record<string, unknown> {
  return rec ? cloneValue(rec) : {};
}

/** Initial dialog draft pre-filled from an existing primer. */
export function duplicatePrimerDraft(source: SeqPrimer, existingNames: readonly string[]): DuplicatePrimerDraft {
  return {
    name: uniqueName(`${source.name} copy`, existingNames),
    bases: source.bases.toUpperCase(),
    savedSite: { start: source.start, end: source.end, strand: source.strand },
    note: noteText(source.notes),
    color: source.color
  };
}

/**
 * Builds an independent duplicate `SeqPrimer` from `source` and the user's draft edits.
 * Assigns a fresh id and unique name, deep-clones notes/raw metadata without sharing
 * references, strips any original `raw.id`, and keeps `raw.locations` only while the
 * binding site still matches `source`.
 */
export function buildDuplicatePrimer(
  source: SeqPrimer,
  draft: DuplicatePrimerInput,
  existingNames: readonly string[],
  id: string = newId("p")
): SeqPrimer {
  const sameSite =
    draft.savedSite.start === source.start &&
    draft.savedSite.end === source.end &&
    draft.savedSite.strand === source.strand;
  const raw = cloneRecord(source.raw);
  delete raw.id;
  if (!sameSite) delete raw.locations;
  const notes = withNote(cloneRecord(source.notes), draft.note, true);
  const trimmedName = draft.name.trim();
  const finalName = uniqueName(trimmedName || `${source.name} copy`, existingNames);
  return {
    id,
    name: finalName,
    start: draft.savedSite.start,
    end: draft.savedSite.end,
    strand: draft.savedSite.strand,
    bases: draft.bases.toUpperCase(),
    ...(draft.color !== undefined ? { color: draft.color } : {}),
    notes,
    raw
  };
}
