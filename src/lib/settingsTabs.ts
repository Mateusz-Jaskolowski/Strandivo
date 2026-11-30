// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// The Settings window's tabs (src/settingsWindow.ts draws them), one per kind of setting,
// so the window no longer grows into one long page. No DOM, so it is unit-tested.

export const SETTINGS_TABS = [
  { id: "general", label: "General" },
  { id: "maps", label: "Maps and sequences" },
  { id: "primers", label: "Primers" },
  { id: "sequencing", label: "Sequencing" },
  { id: "plasmid", label: "Plasmid info" },
  { id: "updates", label: "Updates and privacy" }
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number]["id"];

export const isSettingsTab = (v: unknown): v is SettingsTab => SETTINGS_TABS.some(t => t.id === v);

/** A tab's name. A browser has nothing to update, so its last tab is about privacy alone. */
export function tabLabel(id: SettingsTab, desktop: boolean): string {
  if (id === "updates" && !desktop) return "Privacy";
  return SETTINGS_TABS.find(t => t.id === id)?.label ?? id;
}

/** The tab an arrow key, Home or End moves to from `id`; the arrows wrap round. */
export function tabAfterKey(id: SettingsTab, key: string): SettingsTab | null {
  const i = SETTINGS_TABS.findIndex(t => t.id === id);
  const n = SETTINGS_TABS.length;
  const to = key === "ArrowRight" ? (i + 1) % n : key === "ArrowLeft" ? (i - 1 + n) % n : key === "Home" ? 0 : key === "End" ? n - 1 : -1;
  return to < 0 ? null : SETTINGS_TABS[to].id;
}
