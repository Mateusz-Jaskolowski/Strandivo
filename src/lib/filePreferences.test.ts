// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { rememberRotation, rememberedRotation } from "../mapRotations.ts";
import { dismissOffer, offerDismissed } from "../detectOffer.ts";

test("uploads keep preferences only in this page, even with keys left by an earlier visit", async t => {
  const upload = "upload:1/file.gb";
  const handle = "web:ab/file.gb";
  const rotations = "strandivo.mapRotations";
  const offers = "strandivo.detectDismissed";
  const storage = new Map([
    [rotations, JSON.stringify({ [upload]: { rotation: 45, at: 1 }, [handle]: { rotation: 60, at: 2 } })],
    [offers, JSON.stringify([upload, handle])]
  ]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v)
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  assert.equal(rememberedRotation(upload), 0);
  assert.equal(offerDismissed(upload), false);
  rememberRotation(upload, 120);
  dismissOffer(upload);
  assert.equal(rememberedRotation(upload), 120);
  assert.equal(offerDismissed(upload), true);
  assert.deepEqual(JSON.parse(storage.get(rotations)!), { [handle]: { rotation: 60, at: 2 } });
  assert.deepEqual(JSON.parse(storage.get(offers)!), [handle]);
  // Fresh modules stand in for a page reload, with the same local storage.
  const fresh = (module: string) => import(`../${module}.ts?reload`);
  const [maps, detection] = await Promise.all([fresh("mapRotations"), fresh("detectOffer")]);
  assert.equal(maps.rememberedRotation(upload), 0);
  assert.equal(detection.offerDismissed(upload), false);
  assert.equal(maps.rememberedRotation(handle), 60);
  assert.equal(detection.offerDismissed(handle), true);
  rememberRotation(upload, 0);
  assert.equal(rememberedRotation(upload), 0);
});
