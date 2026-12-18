// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Which files the user has waved away the "look for features" offer on, kept in this
// app's local storage like the remembered read checks (src/readChecks.ts). Without this a
// sparsely annotated plasmid would ask again every time it was opened.

import { keyLasts } from "./webFiles.ts";

const KEY = "strandivo.detectDismissed";

const uploads = new Set<string>();

function read(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(v)) return [];
    const kept = v.filter((x): x is string => typeof x === "string" && keyLasts(x));
    if (kept.length !== v.length) save(kept);
    return kept;
  } catch {
    return [];
  }
}

export function offerDismissed(path: string | null): boolean {
  if (!path) return false;
  const stored = read();
  return keyLasts(path) ? stored.includes(path) : uploads.has(path);
}

/** Remembers that this file's offer was waved away. Detection is still in the Tools menu. */
export function dismissOffer(path: string | null) {
  if (!path) return;
  if (!keyLasts(path)) {
    uploads.add(path);
    return;
  }
  const all = read();
  if (all.includes(path)) return;
  save([...all, path]);
}

function save(paths: string[]) {
  try {
    // Keep the list from growing without end; the oldest ones matter least.
    localStorage.setItem(KEY, JSON.stringify(paths.slice(-500)));
  } catch {
    /* storage full or unavailable: the offer just shows again next time */
  }
}
