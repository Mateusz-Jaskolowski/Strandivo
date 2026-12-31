// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Duplicating primers: independent identity, metadata cloning, collision naming,
// and DocStore undo/redo isolation. Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

import { DocStore } from "../doc/store.ts";
import { buildDuplicatePrimer, duplicatePrimerDraft } from "./primerDuplicate.ts";
import { basesIn, reverseComplement, type SeqData, type SeqPrimer } from "./seqdata.ts";

function synthetic(n: number): string {
  let x = 20261;
  let out = "";
  for (let i = 0; i < n; i++) {
    x = (x * 48271) % 2147483647;
    out += "ACGT"[(x >>> 12) & 3];
  }
  return out;
}

const seq = synthetic(200);

const makePrimer = (over: Partial<SeqPrimer> = {}): SeqPrimer => ({
  id: "p-orig",
  name: "P1",
  start: 20,
  end: 39,
  strand: 1,
  bases: seq.slice(20, 40),
  color: "#6FAEE0",
  notes: { note: ["Line 1", "Line 2"], created_by: ["Alice"], extra: [{ tag: "v1" }] },
  raw: {
    id: "p-orig",
    labelColor: "#112233",
    vendor: { name: "IDT", scales: ["25nm"] }
  },
  ...over
});

test("repeated duplication resolves name collisions sequentially", () => {
  const src = makePrimer({ name: "P1" });
  const firstDraft = duplicatePrimerDraft(src, ["P1"]);
  assert.equal(firstDraft.name, "P1 copy");
  const first = buildDuplicatePrimer(src, firstDraft, ["P1"]);
  assert.equal(first.name, "P1 copy");

  const secondDraft = duplicatePrimerDraft(src, ["P1", first.name]);
  assert.equal(secondDraft.name, "P1 copy 2");
  const second = buildDuplicatePrimer(src, secondDraft, ["P1", first.name]);
  assert.equal(second.name, "P1 copy 2");

  const thirdDraft = duplicatePrimerDraft(src, ["P1", "P1 copy", "P1 copy 2"]);
  assert.equal(thirdDraft.name, "P1 copy 3");

  // Blank or whitespace-only name falls back to a unique "<source> copy" name.
  const blank = buildDuplicatePrimer(src, { ...firstDraft, name: "   " }, ["P1", "P1 copy"]);
  assert.equal(blank.name, "P1 copy 2");

  // Colliding explicitly typed name gets disambiguated.
  const colliding = buildDuplicatePrimer(src, { ...firstDraft, name: "P1" }, ["P1"]);
  assert.equal(colliding.name, "P1 2");
});

test("duplicates keep identical coordinates across reverse, tailed, mismatched, origin-crossing and multipart primers", () => {
  const revBases = reverseComplement(seq.slice(50, 70));
  const tailedBases = "GAATTC" + seq.slice(80, 100);
  const mismatchedSite = seq.slice(110, 130);
  const mismatchedBases = mismatchedSite.slice(0, 8) + (mismatchedSite[8] === "A" ? "C" : "A") + mismatchedSite.slice(9);
  const acrossBases = basesIn(seq, { start: 190, end: 9 });

  const cases: { label: string; primer: SeqPrimer }[] = [
    { label: "reverse", primer: makePrimer({ id: "p-rev", name: "Rev", start: 50, end: 69, strand: -1, bases: revBases }) },
    { label: "tailed", primer: makePrimer({ id: "p-tail", name: "Tail", start: 80, end: 99, strand: 1, bases: tailedBases }) },
    { label: "mismatched", primer: makePrimer({ id: "p-mut", name: "Mut", start: 110, end: 129, strand: 1, bases: mismatchedBases }) },
    { label: "origin-crossing", primer: makePrimer({ id: "p-ori", name: "Ori", start: 190, end: 9, strand: 1, bases: acrossBases }) },
    {
      label: "multipart",
      primer: makePrimer({
        id: "p-join",
        name: "Join",
        start: 190,
        end: 9,
        strand: -1,
        bases: reverseComplement(acrossBases),
        raw: { id: "p-join", locations: [{ start: 190, end: 199 }, { start: 0, end: 9 }], custom: "kept" }
      })
    }
  ];

  for (const { label, primer } of cases) {
    const draft = duplicatePrimerDraft(primer, [primer.name]);
    const copy = buildDuplicatePrimer(primer, draft, [primer.name]);
    assert.notEqual(copy.id, primer.id, `${label}: fresh id`);
    assert.equal(copy.start, primer.start, `${label}: start`);
    assert.equal(copy.end, primer.end, `${label}: end`);
    assert.equal(copy.strand, primer.strand, `${label}: strand`);
    assert.equal(copy.bases, primer.bases.toUpperCase(), `${label}: bases`);
    assert.equal(copy.color, primer.color, `${label}: color`);
    assert.equal(copy.raw.id, undefined, `${label}: raw.id stripped`);
    if (primer.raw.locations) {
      assert.deepEqual(copy.raw.locations, primer.raw.locations, `${label}: raw.locations kept when site unchanged`);
      assert.notEqual(copy.raw.locations, primer.raw.locations, `${label}: raw.locations cloned`);
    }
  }
});

test("metadata cloning preserves non-note qualifiers and drops stale raw.locations when site moves or flips", () => {
  const src = makePrimer({
    raw: {
      id: "p-orig",
      labelColor: "#112233",
      locations: [{ start: 20, end: 29 }, { start: 30, end: 39 }],
      nested: { items: ["a", "b"] }
    }
  });

  // Unchanged site: preserves raw.locations and non-note qualifiers without sharing references.
  const sameDraft = duplicatePrimerDraft(src, [src.name]);
  const sameCopy = buildDuplicatePrimer(src, { ...sameDraft, note: "Edited note\nSecond line" }, [src.name]);
  assert.deepEqual(sameCopy.notes.note, ["Edited note", "Second line"]);
  assert.deepEqual(sameCopy.notes.created_by, ["Alice"]);
  assert.deepEqual(sameCopy.notes.extra, [{ tag: "v1" }]);
  assert.notEqual(sameCopy.notes, src.notes);
  assert.notEqual(sameCopy.notes.created_by, src.notes.created_by);
  assert.notEqual((sameCopy.notes.extra as unknown[])[0], (src.notes.extra as unknown[])[0]);
  assert.notEqual(sameCopy.raw, src.raw);
  assert.equal(sameCopy.raw.id, undefined);
  assert.equal(sameCopy.raw.labelColor, "#112233");
  assert.deepEqual(sameCopy.raw.locations, src.raw.locations);
  assert.notEqual(sameCopy.raw.locations, src.raw.locations);
  assert.notEqual((sameCopy.raw.locations as unknown[])[0], (src.raw.locations as unknown[])[0]);
  assert.notEqual(sameCopy.raw.nested, src.raw.nested);

  // Mutating the duplicate's nested metadata does not touch the original.
  (sameCopy.notes.created_by as string[]).push("Bob");
  (sameCopy.raw.locations as { start: number; end: number }[])[0].start = 99;
  assert.deepEqual(src.notes.created_by, ["Alice"]);
  assert.equal((src.raw.locations as { start: number; end: number }[])[0].start, 20);

  // Moved binding site: raw.locations is dropped.
  const movedCopy = buildDuplicatePrimer(
    src,
    { ...sameDraft, savedSite: { start: 21, end: 40, strand: 1 } },
    [src.name]
  );
  assert.equal("locations" in movedCopy.raw, false);
  assert.equal(movedCopy.raw.labelColor, "#112233");

  // Flipped strand on same coordinates: raw.locations is also dropped.
  const flippedCopy = buildDuplicatePrimer(
    src,
    { ...sameDraft, savedSite: { start: 20, end: 39, strand: -1 }, bases: reverseComplement(src.bases) },
    [src.name]
  );
  assert.equal("locations" in flippedCopy.raw, false);
});

test("DocStore integration: undo, redo, and independent editing or deletion of duplicate", () => {
  const orig = makePrimer();
  const initial: SeqData = {
    name: "pTest",
    description: "",
    circular: true,
    sequence: seq,
    features: [],
    primers: [orig],
    sources: []
  };
  const store = new DocStore(initial);
  const draft = duplicatePrimerDraft(orig, store.data.primers.map(p => p.name));
  const copy = buildDuplicatePrimer(orig, { ...draft, color: "#6CC2B0", note: "Copy note" }, store.data.primers.map(p => p.name));

  store.apply(
    { ...store.data, primers: [...store.data.primers, copy] },
    "Duplicate primer",
    { range: { start: copy.start, end: copy.end }, focus: { kind: "primer", id: copy.id } }
  );
  assert.equal(store.data.primers.length, 2);
  assert.equal(store.undoLabel, "Duplicate primer");
  assert.deepEqual(store.selection.focus, { kind: "primer", id: copy.id });

  // Single Undo removes only the duplicate and leaves original intact.
  assert.equal(store.undo(), true);
  assert.equal(store.data.primers.length, 1);
  assert.equal(store.data.primers[0], orig);

  // Redo restores the duplicate.
  assert.equal(store.redo(), true);
  assert.equal(store.data.primers.length, 2);
  assert.equal(store.data.primers[1].id, copy.id);

  // Editing the duplicate leaves the original completely untouched.
  const editedCopy: SeqPrimer = { ...copy, name: "P1 edited", color: "#8CC46B", notes: { note: ["Changed"] } };
  store.apply(
    { ...store.data, primers: store.data.primers.map(p => (p.id === copy.id ? editedCopy : p)) },
    "Edit primer"
  );
  assert.equal(store.data.primers.find(p => p.id === orig.id), orig);
  assert.equal(store.data.primers.find(p => p.id === copy.id)?.name, "P1 edited");

  // Deleting the duplicate leaves the original completely untouched.
  store.apply(
    { ...store.data, primers: store.data.primers.filter(p => p.id !== copy.id) },
    "Delete primer"
  );
  assert.equal(store.data.primers.length, 1);
  assert.equal(store.data.primers[0], orig);
});
