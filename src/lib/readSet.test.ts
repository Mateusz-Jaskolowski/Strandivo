// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { ReadSet } from "../sanger/readSet.ts";

const file = { name: "read.fa", path: "/read.fa", bytes: new TextEncoder().encode(">read\nACGT\n") };
const reference = () => ({ name: "test", sequence: "ACGT", circular: false, features: [], version: "1" });

for (const fails of [false, true]) {
  test(`closing a tab ignores a late alignment ${fails ? "failure" : "result"} and cancels the queued run`, async t => {
    let started!: () => void;
    const starting = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let runs = 0;
    const align = async () => {
      runs++;
      started();
      await pending;
      if (fails) throw new Error("late failure");
      return { reads: [], clones: [] };
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: { __strandivoAlign: align } });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
    });

    const reads = new ReadSet(reference);
    let remembered = 0;
    reads.onChange(() => { if (!reads.running) remembered++; });
    const adding = reads.addFiles([file]);
    await starting;
    await reads.run();
    const before = reads.results;
    reads.dispose();
    finish();
    // A late failure would also try to create an error toast here, without a DOM.
    await adding;
    assert.equal(runs, 1);
    assert.equal(remembered, 0);
    assert.equal(reads.running, false);
    assert.equal(reads.results, before);
  });
}

test("a file still being parsed when its tab closes is ignored", async () => {
  const reads = new ReadSet(reference);
  const adding = reads.addFiles([file]);
  reads.dispose();
  await adding;
  assert.equal(reads.count, 0);
});
