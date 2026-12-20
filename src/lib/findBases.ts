// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { dnaUpper, reverseComplement } from "./dna.ts";

const IUPAC: Record<string, string> = { R: "[AG]", Y: "[CT]", S: "[GC]", W: "[AT]", K: "[GT]", M: "[AC]", B: "[CGT]", D: "[AGT]", H: "[ACT]", V: "[ACG]", N: "[ACGT]" };

function baseRegex(q: string): RegExp {
  return new RegExp(
    q
      .split("")
      .map(c => IUPAC[c] ?? c)
      .join(""),
    "g"
  );
}

/** Find overlapping matches on both strands, counting palindromes only once. */
export function findBases(sequence: string, circular: boolean, query: string, limit: number) {
  const hits: { start: number; end: number; strand: 1 | -1 }[] = [];
  const dna = dnaUpper(query.replace(/\s+/g, ""));
  if (limit <= 0 || dna.length < 3 || !/^[ACGTRYSWKMBDHVN]+$/.test(dna)) return hits;
  const n = sequence.length;
  const text = dnaUpper(circular ? sequence + sequence.slice(0, dna.length - 1) : sequence);
  const add = (pattern: string, strand: 1 | -1) => {
    const re = baseRegex(pattern);
    let m: RegExpExecArray | null;
    while (hits.length < limit && (m = re.exec(text))) {
      const start = m.index;
      if (start >= n) break;
      hits.push({ start, end: (start + dna.length - 1) % n, strand });
      re.lastIndex = start + 1;
    }
  };
  add(dna, 1);
  const rc = reverseComplement(dna);
  if (rc !== dna) add(rc, -1);
  return hits;
}
