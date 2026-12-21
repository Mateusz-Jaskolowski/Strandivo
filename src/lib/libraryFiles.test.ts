// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";

test("desktop libraries exchange text through the picker without sending paths or using generic file commands", async t => {
  const calls: unknown[] = [];
  const files = [{ name: "one.tsv", text: "first" }, { name: "two.txt", text: "second" }];
  const invoke = async (command: string, args: unknown) => {
    calls.push([command, args]);
    if (command === "import_library_files") return files;
    if (command === "export_library_file") return false;
    throw new Error(command);
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: { invoke } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const { importLibraryFiles, exportLibraryFile } = await import("../platform.ts");
  assert.deepEqual(await importLibraryFiles("library"), files);
  assert.deepEqual(await importLibraryFiles("enzymes"), files);
  assert.equal(await exportLibraryFile("primers"), false);
  assert.equal(await exportLibraryFile("stock", "{}"), false);
  assert.deepEqual(calls, [
    ["import_library_files", {}],
    ["import_library_files", {}],
    ["export_library_file", { table: "primers", json: null }],
    ["export_library_file", { table: "stock", json: "{}" }]
  ]);
});
