// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// Updating from inside the app (part 2 of docs/updates-feedback-usage-plan.md): checks a
// few seconds after the main window opens and then at most once a day, or when the user
// picks Check for Updates…, and offers what it finds in a quiet strip under the app bar,
// never a dialog. Installing goes through the ordinary quit (src-tauri/src/updates.rs),
// so unsaved tabs are asked about first, and it never restarts on its own. After an
// update, the start says so in the same strip, which goes once it has been seen a while;
// Help → What's New… shows this copy's notes whenever they are wanted. With Include preview
// updates on, checks ask the preview feed, which offers release candidates too.

import { h, toast } from "./ui/dom.ts";
import { iconSvg } from "./ui/icons.ts";
import { openDialog } from "./ui/modal.ts";
import { appVersion, canUpdate, checkForUpdate, downloadUpdate, dropPreviewUpdate, openWhatsNew, restartToUpdate, takeUpdateFailure, type UpdateInfo } from "./platform.ts";
import { dueForCheck, onChannel, parseMemory, progressText, shouldOffer, versionLabel, wasUpdated, type UpdateMemory } from "./lib/updates.ts";
import { isPrerelease, releaseNotesFor, shortNotes } from "./lib/changelog.ts";
import { loadSettings, onSettingsChanged } from "./settings.ts";
import { track } from "./usage.ts";
// The notes of the version this copy is, built in: shown after an update, with no network.
import changelog from "../CHANGELOG.md?raw";

const KEY = "strandivo.updates";
/** The first automatic check waits this long, so it never competes with opening files. */
const FIRST_CHECK_MS = 5000;
/** How often an app left open asks itself whether a day has passed. */
const RECHECK_MS = 60 * 60 * 1000;
/** How long "Strandivo was updated to …" stays in front of the user before it goes. */
const UPDATED_NOTE_MS = 20_000;
/** How often that time is counted. */
const NOTE_TICK_MS = 500;

function remembered(): UpdateMemory {
  try {
    return parseMemory(localStorage.getItem(KEY));
  } catch {
    return {};
  }
}

function remember(patch: UpdateMemory) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...remembered(), ...patch }));
  } catch {
    /* storage unavailable: the app checks again next time */
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface Updates {
  /** The strip, to place under the app bar. */
  el: HTMLElement;
  /** Check now; `asked` = the user picked Check for Updates…, so say when there is none. */
  check(asked: boolean): Promise<void>;
  /**
   * Says "Strandivo was updated to …" if this start follows an update (run once at start),
   * until it has been in front of the user for `hideAfterMs` (e2e passes a shorter time).
   */
  announce(hideAfterMs?: number): Promise<void>;
  /** Help → What's New…: this copy's own notes. */
  whatsNew(): Promise<void>;
  /**
   * In a browser: a file this page needs is gone, as the page was left open across a new
   * deployment, whose files have other names. Offers the reload that fixes it.
   */
  offerReload(): void;
}

/**
 * A version's short notes in a small dialog, with the full notes a click away on
 * strandivo.com, or for a release candidate, which the website doesn't list, on its GitHub
 * release. `lines` are plain text; with none, the dialog only points there.
 */
export function showWhatsNew(version: string, lines: string[]) {
  const where = isPrerelease(version) ? "GitHub" : "strandivo.com";
  const dlg = openDialog({ title: `What's new in Strandivo ${version}`, width: 480 });
  dlg.body.replaceChildren(...(lines.length ? lines : [`Release notes for this version are on ${where}.`]).map(l => h("p", { class: "sv-whats-new" }, l)));
  dlg.footer.replaceChildren(
    h("button", { type: "button", class: "sv-btn", onclick: () => void openWhatsNew(version).catch(e => toast(errorText(e), "error", 6000)) }, `More on ${where}`),
    h("button", { type: "button", class: "sv-btn sv-btn-primary", onclick: () => dlg.close() }, "Close")
  );
}

/** `until`: nothing is checked on its own before it settles (the welcome window closing). */
export function startUpdates(until: Promise<unknown> = Promise.resolve()): Updates {
  const el = h("div", { class: "sv-update", role: "status", hidden: true });
  let checking = false;
  /** The update on offer, and how far it has got. */
  let found: UpdateInfo | null = null;
  let downloading = false;
  let ready = false;
  /** The update the strip is about (its offer, download or failure), if it is about one. */
  let about: UpdateInfo | null = null;
  /** Preview updates were turned on or off while busy: check on the new channel after. */
  let channelChanged = false;
  /** Nothing is checked on its own until `until` settles. */
  let held = true;

  const button = (label: string, onclick: () => void, primary = false) =>
    h("button", { type: "button", class: `sv-btn sv-btn-small${primary ? " sv-btn-primary" : ""}`, onclick }, label);

  function hide() {
    el.hidden = true;
    el.replaceChildren();
    about = null;
  }

  /** Puts a message in the strip; returns its text, which is in the strip while it shows. */
  function show(icon: "download" | "warn", text: string, ...actions: HTMLElement[]): HTMLElement {
    const shown = h("span", { class: "sv-offer-text" }, text);
    el.replaceChildren(iconSvg(icon, 16), shown, ...actions);
    el.hidden = false;
    about = null;
    return shown;
  }

  function showOffer() {
    if (!found) return;
    const u = found;
    if (ready) {
      show("download", `Strandivo ${versionLabel(u.version)} is ready to install.`, button("Restart now", () => void restart(), true), button("Later", hide));
      about = u;
      return;
    }
    show(
      "download",
      `Strandivo ${versionLabel(u.version)} is available.`,
      button("What's new…", () => showWhatsNew(u.version, shortNotes(u.notes))),
      button("Install and restart", () => void install(), true),
      button("Skip this version", () => {
        remember({ skipped: u.version });
        hide();
      }),
      button("Later", hide)
    );
    about = u;
  }

  async function install() {
    if (!found || downloading) return;
    const u = found;
    downloading = true;
    const progress = h("span", { class: "sv-offer-text" }, progressText(0, null));
    el.replaceChildren(iconSvg("download", 16), progress);
    el.hidden = false;
    about = u;
    try {
      await downloadUpdate(p => (progress.textContent = progressText(p.downloaded, p.total)));
      downloading = false;
      // Preview updates were turned off meanwhile, which dropped this one.
      if (found !== u) return checkAfterChannelChange();
      ready = true;
      await restart();
    } catch (e) {
      downloading = false;
      if (found !== u) return checkAfterChannelChange();
      show("warn", errorText(e), button("Try again", () => void install()), button("Later", hide));
      about = u;
    }
  }

  async function restart() {
    const u = found;
    try {
      // Quits once unsaved tabs are dealt with; if the user keeps one open, the strip stays.
      await restartToUpdate();
    } catch (e) {
      if (found !== u) return;
      show("warn", errorText(e), button("Later", hide));
      about = u;
      return;
    }
    showOffer();
  }

  async function check(asked: boolean) {
    if (checking || downloading) return;
    if (!canUpdate()) {
      if (asked) toast("Automatic updates are only in the desktop app.", "info", 5000);
      return;
    }
    checking = true;
    try {
      const u = await checkForUpdate(loadSettings().previewUpdates === true);
      remember({ lastCheck: Date.now() });
      if (!u) {
        if (asked) toast("Strandivo is up to date.", "success", 4000);
        return;
      }
      // Asked on the preview feed just before preview updates were turned off. The shell
      // kept the preview in place of what it had found before, a downloaded release
      // included, so the strip forgets that too; with automatic checks on, the check on the
      // release feed that follows offers the release again, as the shell then has it.
      if (!onChannel(u.version, loadSettings().previewUpdates === true)) {
        found = null;
        ready = false;
        if (about) hide();
        return void dropPreviewUpdate().catch(() => {});
      }
      if (!shouldOffer(u.version, remembered(), asked)) return;
      // Ready only if the shell has the download: a check can replace what it had.
      ready = u.ready;
      found = u;
      showOffer();
    } catch (e) {
      // Offline, or a build that can't update: only worth saying when asked.
      if (asked) toast(errorText(e), "error", 8000);
    } finally {
      checking = false;
      checkAfterChannelChange();
    }
  }

  /**
   * Include preview updates was turned on or off: with automatic checks on, check on the new
   * channel at once, rather than a day later, or once the check or download under way ends.
   */
  function checkOnChannel() {
    if (held || !loadSettings().checkForUpdates) return;
    if (checking || downloading) channelChanged = true;
    else void check(false);
  }

  function checkAfterChannelChange() {
    if (!channelChanged) return;
    channelChanged = false;
    checkOnChannel();
  }

  /**
   * Preview updates were turned off: a preview on offer goes, with its download, and a
   * preview already installed stays until a newer release is offered.
   */
  function dropPreview() {
    if (found && isPrerelease(found.version)) {
      found = null;
      ready = false;
    }
    if (about && isPrerelease(about.version)) hide();
    void dropPreviewUpdate().catch(() => {});
  }

  const checkIfDue = () => {
    if (!held && dueForCheck(remembered(), Date.now(), loadSettings().checkForUpdates)) void check(false);
  };

  /** "Strandivo was updated to …", while the strip shows it. */
  let updatedNote: HTMLElement | null = null;
  const noteShowing = () => !!updatedNote && !el.hidden && el.contains(updatedNote);

  /** A version's notes from the copy's own CHANGELOG.md, with no network. */
  function showOwnNotes(version: string) {
    const notes = releaseNotesFor(changelog, version);
    showWhatsNew(version, notes?.summary ? [notes.summary] : []);
  }

  async function whatsNew() {
    // Seen now, so the note has nothing more to say.
    if (noteShowing()) hide();
    showOwnNotes((await appVersion()) ?? __APP_VERSION__);
  }

  async function announce(hideAfterMs = UPDATED_NOTE_MS) {
    const version = await appVersion();
    if (!version) return;
    const memory = remembered();
    remember({ shownVersion: version });
    if (!wasUpdated(memory, version)) return;
    track("update_installed");
    if (!el.hidden) return;
    const note = show(
      "download",
      `Strandivo was updated to ${versionLabel(version)}.`,
      button("What's new…", () => {
        hide();
        showOwnNotes(version);
      }),
      button("Close", hide)
    );
    updatedNote = note;
    // It is news, not a question, so it goes by itself, unlike every other message here.
    // Its time counts only while the window is in front and neither the pointer nor the
    // keyboard is on it: timed from the start, it could go by unseen behind another window.
    let seen = 0;
    const timer = setInterval(() => {
      if (updatedNote !== note || !noteShowing()) return clearInterval(timer);
      const inUse = el.matches(":hover") || el.contains(document.activeElement);
      if (document.visibilityState === "visible" && document.hasFocus() && !inUse) seen += NOTE_TICK_MS;
      if (seen < hideAfterMs) return;
      clearInterval(timer);
      hide();
    }, NOTE_TICK_MS);
  }

  void takeUpdateFailure().then(why => why && show("warn", why, button("Later", hide)));
  void until.finally(() => {
    held = false;
    void announce();
    setTimeout(checkIfDue, FIRST_CHECK_MS);
  });
  setInterval(checkIfDue, RECHECK_MS);
  // Turning checks back on in Settings checks then, if a day has passed; changing the
  // channel checks at once.
  let preview = loadSettings().previewUpdates === true;
  onSettingsChanged(s => {
    if ((s.previewUpdates === true) !== preview) {
      preview = s.previewUpdates === true;
      if (!preview) dropPreview();
      checkOnChannel();
    } else if (s.checkForUpdates) checkIfDue();
  });

  function offerReload() {
    show("download", "Strandivo has been updated. Reload the page to continue.", button("Reload", () => location.reload(), true));
  }

  return { el, check, announce, whatsNew, offerReload };
}
