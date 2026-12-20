// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import type { Difference } from "./types.ts";

/** Count only the differences already accepted by the core. A missing score is distinct
 * from Q0. Use the difference itself, since alignment columns encode both as zero. */
export function differenceCounts(groups: readonly (readonly Difference[])[]) {
  let scored = 0;
  let unscored = 0;
  let uncertain = 0;
  for (const differences of groups) {
    for (const d of differences) {
      if (!d.confident) uncertain++;
      else if (d.quality === null) unscored++;
      else scored++;
    }
  }
  return { total: scored + unscored, scored, unscored, uncertain };
}

export function qualityText(quality: number | null, estimated: boolean): string {
  if (quality === null) return "quality unknown";
  return estimated ? `estimated Q${quality}` : `Q${quality}`;
}

export function scoreBreakdown(total: number, unscored: number): string {
  return `${total - unscored} scored, ${unscored} unscored`;
}
