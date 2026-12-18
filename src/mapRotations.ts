// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// How far each file's map is turned, so a plasmid opens the way it was last shown. Kept in
// this app's local storage by path, like the reads remembered for a file
// (src/readChecks.ts), so the file itself never changes. Label size is a setting, the
// same for every file, and zoom isn't kept: every map opens fitted to the window.

import { keyLasts } from "./webFiles.ts";

const KEY = "strandivo.mapRotations";
/** Files remembered at most; the longest unused go first. */
const LIMIT = 300;
const uploads = new Map<string, number>();

type Stored = Record<string, { rotation: number; at: number }>;

function load(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const stale = Object.keys(v).filter(path => !keyLasts(path));
    if (stale.length) {
      for (const path of stale) delete v[path];
      save(v);
    }
    return v;
  } catch {
    return {};
  }
}

/** The rotation last given to the map of the file at `path`, in degrees; 0 if none. */
export function rememberedRotation(path: string): number {
  const stored = load();
  const r = keyLasts(path) ? stored[path]?.rotation : uploads.get(path);
  return typeof r === "number" && Number.isFinite(r) ? ((Math.round(r) % 360) + 360) % 360 : 0;
}

/** Remembers the map's rotation for the file; 0 forgets it. */
export function rememberRotation(path: string, rotation: number) {
  if (!keyLasts(path)) {
    if (rotation) uploads.set(path, rotation);
    else uploads.delete(path);
    return;
  }
  const all = load();
  if (rotation) all[path] = { rotation, at: Date.now() };
  else if (all[path]) delete all[path];
  else return;
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, LIMIT);
  save(Object.fromEntries(kept));
}

function save(all: Stored) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage full or unavailable: the rotation just isn't remembered */
  }
}
