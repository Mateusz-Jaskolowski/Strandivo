// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isSettingsTab, SETTINGS_TABS, tabAfterKey, tabLabel } from "./settingsTabs.ts";

test("a tab is one of Settings' own, as anything kept or sent may be stale", () => {
  assert.ok(isSettingsTab("primers") && isSettingsTab("updates"));
  for (const bad of ["", "Primers", "privacy", null, undefined, 3, "toString"]) assert.equal(isSettingsTab(bad), false, String(bad));
  assert.equal(new Set(SETTINGS_TABS.map(t => t.id)).size, SETTINGS_TABS.length);
});

test("a browser's last tab is Privacy, as it has nothing to update", () => {
  assert.equal(tabLabel("updates", true), "Updates and privacy");
  assert.equal(tabLabel("updates", false), "Privacy");
  assert.equal(tabLabel("maps", false), "Maps and sequences");
});

test("the arrow keys move along the tabs and wrap round, Home and End go to the ends", () => {
  assert.equal(tabAfterKey("general", "ArrowRight"), "maps");
  assert.equal(tabAfterKey("general", "ArrowLeft"), "updates");
  assert.equal(tabAfterKey("updates", "ArrowRight"), "general");
  assert.equal(tabAfterKey("primers", "Home"), "general");
  assert.equal(tabAfterKey("primers", "End"), "updates");
  assert.equal(tabAfterKey("primers", "Enter"), null);
});

test("the shell passes on only the tabs Settings has", () => {
  // src-tauri/src/lib.rs checks a requested tab before keeping it for the Settings window.
  const shell = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const listed = shell.match(/const SETTINGS_TABS: &\[&str\] = &\[([^\]]*)\]/)?.[1];
  assert.ok(listed, "SETTINGS_TABS in src-tauri/src/lib.rs");
  assert.deepEqual([...listed.matchAll(/"([a-z]+)"/g)].map(m => m[1]), SETTINGS_TABS.map(t => t.id));
});
