// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Keep in sync with crates/seqcore-json. Bound the input to one request, not the
// size of a document a user can open. See docs/agents/reads.md for the workload.
export const MAX_SEQUENCE_BYTES = 8 * 1024 * 1024;
export const MAX_TRACE_SAMPLES = 16 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 128 * 1024 * 1024;

/** Avoid making a second, encoded copy just to find out whether a string fits. */
export function fitsUtf8(text: string, limit: number): boolean {
  if (text.length > limit) return false;
  if (text.length * 3 <= limit) return true; // At most three bytes per UTF-16 code unit.
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > limit) return false;
    if (code >= 0x10000) i++;
  }
  return true;
}

export function checkRequestSize(body: string) {
  if (!fitsUtf8(body, MAX_REQUEST_BYTES)) throw new Error("The request is too large to process (128 MiB maximum).");
}
