// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { DocStore } from "../doc/store.ts";
import type { LabFields } from "./labinfo.ts";

const data = { name: "test", description: "", sequence: "ACGT", circular: true, features: [], primers: [], sources: [] };
const location = (value: string): LabFields => [["Stored at", value]];

test("typing in a lab field undoes as one edit without changing the sequence or selection", () => {
  const store = new DocStore(data, location("A"));
  let dataEvents = 0;
  store.subscribe(c => { if (c.data) dataEvents++; });
  store.setLabFields(location("B"), "Edit lab field", "lab:Stored at");
  store.setLabFields(location("B2"), "Edit lab field", "lab:Stored at");
  store.select({ caret: 3 });
  assert.ok(store.dirty);
  assert.ok(store.undo());
  assert.deepEqual(store.labFields, location("A"));
  assert.equal(store.selection.caret, 3);
  assert.equal(store.dirty, false);
  assert.equal(store.canUndo, false);
  assert.ok(store.redo());
  assert.deepEqual(store.labFields, location("B2"));
  assert.equal(store.data, data);
  assert.equal(dataEvents, 0);
});

test("sequence and lab edits share undo order and a new field edit clears redo", () => {
  const store = new DocStore(data);
  store.setLabFields(location("A"), "Add field");
  store.apply({ ...data, name: "renamed" }, "Rename");
  store.setLabFields([], "Remove field");
  assert.equal(store.undoLabel, "Remove field");
  store.undo();
  assert.equal(store.data.name, "renamed");
  assert.deepEqual(store.labFields, location("A"));
  store.undo();
  assert.equal(store.data, data);
  assert.deepEqual(store.labFields, location("A"));
  store.undo();
  assert.equal(store.dirty, false);
  store.redo();
  store.redo();
  assert.equal(store.data.name, "renamed");
  assert.deepEqual(store.labFields, location("A"));
  store.setLabFields(location("B"), "Edit field");
  assert.equal(store.canRedo, false);
});

test("typing across an in-flight save can undo to the exact fields written", () => {
  const store = new DocStore(data);
  store.setLabFields(location("A"), "Edit field", "lab:Stored at");
  const written = store.snapshotForSave();
  store.setLabFields(location("A1"), "Edit field", "lab:Stored at");
  store.markSaved(written);
  assert.ok(store.dirty);
  store.undo();
  assert.deepEqual(store.labFields, location("A"));
  assert.equal(store.dirty, false);
  store.redo();
  assert.deepEqual(store.labFields, location("A1"));
  assert.ok(store.dirty);
});
