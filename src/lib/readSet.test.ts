// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { ReadSet } from "../sanger/readSet.ts";
import { loadSettings } from "../settings.ts";

const file = { name: "read.fa", path: "/read.fa", bytes: new TextEncoder().encode(">read\nACGT\n") };
const reference = () => ({ name: "test", sequence: "ACGT", circular: false, features: [] });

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
    mockAlignment(t, align);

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

test("records in one file keep separate groups and their order through both ways of saving", async t => {
  const { checkFileText, parseCheckFile, matchByName } = await import("./readCheck.ts");
  const { rememberedReads, rememberReads } = await import("../readChecks.ts");
  const storage = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v)
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const make = () => {
    const set = new ReadSet(reference);
    set.run = async () => {};
    return set;
  };
  const many = { name: "many.fa", path: "/many.fa", bytes: new TextEncoder().encode(">one\nAAA\n>two\nCCC\n>three\nGGG\n>four\nTTT\n>removed\nACG\n") };
  const set = make();
  await set.addFiles([many, file]);
  const ids = set.reads.map(r => r.id);
  set.groupReads([ids[0], ids[2]]);
  set.groupReads([ids[1], ids[3]]);
  set.remove(4);
  set.applyDrop({ order: [ids[3], ids[1], ids[5], ids[2], ids[0]], moved: null });
  const check = { reference: "/ref.gb", reads: set.saved() };
  assert.equal(check.reads.length, 5);
  rememberReads(check.reference, check);
  const text = checkFileText("/x.svcheck", check);
  assert.equal(JSON.parse(text).version, 2);
  assert.ok(!text.includes("AAA"));
  const moved = matchByName(parseCheckFile(text, "/elsewhere/x.svcheck"), [file.path, many.path]);
  for (const c of [rememberedReads(check.reference)!, moved]) {
    const again = make();
    await again.addFiles([file, many], c.reads);
    assert.deepEqual(again.groups().map(g => g.reads.map(i => again.reads[i].name)), [["four", "two"], ["read"], ["three", "one"]]);
    assert.deepEqual(again.saved(), check.reads);
  }
  const old = make();
  await old.addFiles([many], [{ path: many.path, clone: "#g1" }]);
  assert.deepEqual(old.groups().map(g => g.reads), [[0, 1, 2, 3, 4]]);
});

function mockAlignment(t: import("node:test").TestContext, align: (request: { reference: string }) => Promise<unknown>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __strandivoAlign: align } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
}

const alignedTo = (name: string) => ({
  reads: [{ name, status: "aligned", differences: [] }],
  clones: [{ key: "first", reads: [0], differences: [], conflicts: [] }]
});

for (const fails of [false, true]) {
  test(`reference edits publish only the latest result after a late ${fails ? "error" : "reply"}`, async t => {
    const ref = reference();
    const reads = new ReadSet(() => ref);
    const requests: string[] = [];
    const published: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    mockAlignment(t, async request => {
      requests.push(request.reference);
      if (requests.length === 1) {
        start();
        await pending;
        if (fails) throw new Error("outdated");
      }
      return alignedTo(request.reference);
    });
    reads.onChange(() => published.push(...(reads.summary()?.readNames ?? [])));
    const adding = reads.addFiles([file]);
    await started;
    for (const sequence of ["ACTT", "ACTG"]) {
      ref.sequence = sequence;
      reads.invalidate(true);
    }
    release();
    await adding;
    assert.deepEqual(requests, ["ACGT", "ACTG"]);
    assert.deepEqual(published, ["ACTG"]);
    assert.equal(reads.stale, false);
  });
}

test("a hidden reference edit clears summaries immediately and waits for Reads to open", async t => {
  const ref = reference();
  const reads = new ReadSet(() => ref);
  let calls = 0;
  mockAlignment(t, async request => {
    calls++;
    return alignedTo(request.reference);
  });
  await reads.addFiles([file]);
  assert.equal(reads.summary()?.aligned, 1);
  ref.sequence = "ACTT";
  reads.invalidate(false);
  assert.equal(reads.summary(), null);
  assert.equal(reads.clones.length, 0);
  assert.equal(calls, 1);
  await reads.refreshIfStale();
  assert.deepEqual(reads.summary()?.readNames, ["ACTT"]);
  assert.equal(calls, 2);
});

test("hidden settings changes clear results and refresh just once on return", async t => {
  const reads = new ReadSet(reference);
  const settings = loadSettings();
  let calls = 0;
  mockAlignment(t, async () => alignedTo(String(++calls)));
  await reads.addFiles([file]);
  reads.applySettings(settings, false);
  assert.equal(reads.summary()?.aligned, 1);
  settings.minQuality++;
  reads.applySettings(settings, false);
  assert.equal(reads.summary(), null);
  assert.equal(reads.clones.length, 0);
  settings.trimCutoff = 0.01;
  reads.applySettings(settings, false);
  assert.equal(calls, 1);
  await reads.refreshIfStale();
  await reads.refreshIfStale();
  assert.equal(calls, 2);
  assert.deepEqual(reads.summary()?.readNames, ["2"]);
  settings.amberAsQ = !settings.amberAsQ;
  reads.applySettings(settings, true);
  assert.equal(calls, 3);
});

test("a hidden settings change discards a pending reply and cancels the queued refresh", async t => {
  const reads = new ReadSet(reference);
  const settings = loadSettings();
  let calls = 0;
  mockAlignment(t, async () => alignedTo(String(++calls)));
  await reads.addFiles([file]);
  const pending = reads.run();
  reads.applySettings({ ...settings, trimCutoff: 0.01 }, true);
  reads.applySettings({ ...settings, amberAsQ: !settings.amberAsQ }, false);
  await pending;
  assert.equal(calls, 2);
  assert.equal(reads.summary(), null);
  assert.equal(reads.stale, true);
  await reads.refreshIfStale();
  assert.deepEqual(reads.summary()?.readNames, ["3"]);
});

test("a failed regroup keeps the new group for retry but none of the old results", async t => {
  const reads = new ReadSet(reference);
  let fail = false;
  mockAlignment(t, async () => {
    if (fail) throw new Error("Interrupted");
    const { reads: [read], clones: [clone] } = alignedTo("one");
    return {
      reads: [read, { ...read, name: "two" }],
      clones: reads.groups().map(group => ({ ...clone, ...group }))
    };
  });
  await reads.addFiles([{ ...file, bytes: new TextEncoder().encode(">one\nAAA\n>two\nCCC\n") }]);
  assert.equal(reads.summary()?.aligned, 2);
  fail = true;
  const failed = new Promise<void>(resolve => {
    const off = reads.onChange(() => {
      if (!reads.running && reads.failure) {
        off();
        resolve();
      }
    });
  });
  reads.groupReads(reads.reads.map(r => r.id));
  assert.equal(reads.summary(), null);
  await failed;
  const grouped = reads.saved();
  assert.equal(reads.clones.length, 0);
  assert.equal(reads.results.length, 0);
  assert.equal(reads.failure, "Alignment failed: Interrupted");
  assert.ok(reads.attention());
  fail = false;
  await reads.refreshIfStale();
  assert.ok(reads.failure, "the error stays until the user retries");
  await reads.run();
  assert.equal(reads.failure, null);
  assert.deepEqual(reads.saved(), grouped);
  assert.deepEqual(reads.clones.map(c => c.reads), [[0, 1]]);
  assert.equal(reads.summary()?.aligned, 2);
  fail = true;
  await reads.run();
  assert.equal(reads.summary(), null);
  reads.clear();
  assert.equal(reads.failure, null);
});
