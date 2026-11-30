// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changesUrl, compareVersions, isPrerelease, looksLikeAddress, notesFor, notesUrl, parseChangelog, releaseNotesFor, releaseUnreleased, shortNotes, summaryProblem, unreleasedProblem } from "./changelog.ts";

const sample = `# What's new

Intro, which isn't a release.

## 0.3.0

Faster maps
and new primer tools.

- Details, for the website.
- More.

## 0.2.0
Only a summary.
`;

test("each version's first paragraph is its short notes, the rest its details", () => {
  const notes = parseChangelog(sample);
  assert.deepEqual(notes.map(n => n.version), ["0.3.0", "0.2.0"]);
  assert.equal(notes[0].summary, "Faster maps and new primer tools.");
  assert.equal(notes[0].details, "- Details, for the website.\n- More.");
  assert.deepEqual(notesFor(sample, "0.2.0"), { version: "0.2.0", summary: "Only a summary.", details: "" });
  assert.equal(notesFor(sample, "9.9.9"), null);
});

test("notes from the server are cut to a few plain lines", () => {
  assert.deepEqual(shortNotes(null), []);
  // What the release script wrote before the changelog: only a link, so nothing to show.
  assert.deepEqual(shortNotes("What's new: https://github.com/o/r/releases/tag/v0.2.0"), []);
  // Notes that name an address aren't shown at all: the dialog then offers strandivo.com.
  for (const bad of ["Download it from strandivo-update.com.", "See www.example.org", "Write to help@example.com.", "Faster.\nftp://x/y", "Visit EXAMPLE.CO.UK now"]) {
    assert.deepEqual(shortNotes(bad), [], bad);
  }
  assert.deepEqual(shortNotes("Faster maps.\n\nNew primer tools."), ["Faster maps.", "New primer tools."]);
  assert.equal(shortNotes("x".repeat(1000))[0].length, 400);
  assert.equal(shortNotes(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")).length, 6);
});

test("the website's address is built from the version alone", () => {
  assert.equal(changesUrl("0.3.0"), "https://strandivo.com/changes#v0.3.0");
});

test("a release candidate's notes are on its GitHub release, as the website never lists one", () => {
  assert.equal(notesUrl("0.3.0"), "https://strandivo.com/changes#v0.3.0");
  assert.equal(notesUrl("0.7.0-rc.1"), "https://github.com/Mateusz-Jaskolowski/Strandivo/releases/tag/v0.7.0-rc.1");
});

test("versions are compared by number, a pre-release before its release", () => {
  assert.equal(compareVersions("0.3.0", "0.2.1"), 1);
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("0.2.1", "0.2.1"), 0);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(compareVersions("0.2.1", "1.0.0-beta.1"), -1);
  // Release candidates: in order among themselves, and before their release.
  assert.equal(compareVersions("0.4.0-rc.1", "0.3.1"), 1);
  assert.equal(compareVersions("0.4.0-rc.2", "0.4.0-rc.10"), -1);
  assert.equal(compareVersions("0.4.0-rc.1", "0.4.0"), -1);
  assert.equal(compareVersions("0.4.0-rc", "0.4.0-rc.1"), -1);
  assert.equal(compareVersions("0.4.0-1", "0.4.0-rc"), -1);
});

test("versions are ordered as the updater orders them", () => {
  // From the oldest; each one is offered over every one before it.
  const ordered = ["0.6.0", "0.7.0-alpha", "0.7.0-alpha.1", "0.7.0-beta", "0.7.0-beta.2", "0.7.0-beta.11", "0.7.0-rc.1", "0.7.0-rc.2", "0.7.0-rc.10", "0.7.0", "0.7.1", "0.10.0", "1.0.0"];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      assert.equal(compareVersions(ordered[i], ordered[j]), Math.sign(i - j), `${ordered[i]} against ${ordered[j]}`);
    }
  }
  // Anything else comes before every version, as a manifest from the server may hold anything.
  assert.equal(compareVersions("latest", "0.0.1"), -1);
  assert.equal(compareVersions("0.0.1", ""), 1);
  assert.equal(compareVersions("oops", "nope"), 0);
  assert.deepEqual(["0.7.0", "0.7.0-rc.2", "0.6.0", "0.7.0-rc.10"].sort(compareVersions), ["0.6.0", "0.7.0-rc.2", "0.7.0-rc.10", "0.7.0"]);
});

test("CHANGELOG.md's short notes are plain and short, as the app shows them", () => {
  const text = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
  const notes = parseChangelog(text);
  assert.ok(notes.length > 0);
  for (const n of notes) {
    assert.ok(n.summary.length > 0 && n.summary.length <= 400, `${n.version}: ${n.summary.length} characters`);
    assert.doesNotMatch(n.summary, /\]\(|`|\*\*/, `${n.version}'s short notes have formatting`);
    // The app wouldn't show them: an address in the notes means they go to the website only.
    assert.equal(looksLikeAddress(n.summary), false, `${n.version}'s short notes name an address (or something like pUC19.gb)`);
  }
});

test("Unreleased becomes the version's section, with a new one above it", () => {
  const log = "# What's new\n\nIntro.\n\n## Unreleased\n\nFaster maps.\n\n- Labels.\n- Picking.\n\n## 0.2.0\n\nOld.\n";
  const out = releaseUnreleased(log, "0.3.0");
  assert.ok("text" in out);
  assert.equal(out.text, "# What's new\n\nIntro.\n\n## Unreleased\n\n## 0.3.0\n\nFaster maps.\n\n- Labels.\n- Picking.\n\n## 0.2.0\n\nOld.\n");
  assert.deepEqual(parseChangelog(out.text).map(n => n.version), ["0.3.0", "0.2.0"]);
  // The new Unreleased is empty, so releasing again has nothing to release.
  assert.match((releaseUnreleased(out.text, "0.4.0") as { problem: string }).problem, /empty/);
  // At the end of the file too.
  const last = releaseUnreleased("## Unreleased\n\nOnly this.\n", "1.0.0");
  assert.ok("text" in last && last.text === "## Unreleased\n\n## 1.0.0\n\nOnly this.\n");
});

test("Unreleased isn't released without short notes the app can show", () => {
  const problem = (log: string, v = "0.3.0") => (releaseUnreleased(log, v) as { problem?: string }).problem ?? null;
  assert.match(problem("## Unreleased\n\n- Labels.\n- Picking.\n")!, /first paragraph is a list/);
  assert.match(problem("## Unreleased\n\nSee **this**.\n")!, /formatting/);
  assert.match(problem("## Unreleased\n\nOpens pUC19.gb faster.\n")!, /address/);
  assert.match(problem("## Unreleased\n\nNew.\n\n## 0.3.0\n\nOld.\n")!, /already has/);
  assert.match(problem("## 0.2.0\n\nOld.\n")!, /no "## Unreleased"/);
  assert.match(problem("## Unreleased\n\nNew.\n", "next")!, /isn't a version/);
  assert.equal(summaryProblem("Faster maps and new primer tools."), null);
});

test("a release candidate goes out with Unreleased's notes, a release with its own", () => {
  const log = "## Unreleased\n\nFaster maps.\n\n- Labels.\n\n## 0.3.0\n\nOld.\n";
  assert.ok(isPrerelease("0.4.0-rc.1") && !isPrerelease("0.4.0") && !isPrerelease("next-1"));
  assert.deepEqual(releaseNotesFor(log, "0.4.0-rc.1"), { version: "0.4.0-rc.1", summary: "Faster maps.", details: "- Labels." });
  assert.equal(releaseNotesFor(log, "0.4.0"), null);
  assert.equal(releaseNotesFor(log, "0.3.0")?.summary, "Old.");
  // A candidate with a section of its own (written by hand) keeps it.
  assert.equal(releaseNotesFor("## 0.4.0-rc.1\n\nOwn.\n\n## Unreleased\n\nOther.\n", "0.4.0-rc.1")?.summary, "Own.");
  // Nothing under Unreleased: no notes, so the release scripts stop.
  assert.equal(releaseNotesFor("## Unreleased\n\n## 0.3.0\n\nOld.\n", "0.4.0-rc.1")?.summary, "");
  assert.equal(unreleasedProblem(log), null);
  assert.match(unreleasedProblem("## Unreleased\n\n- Only bullets.\n")!, /is a list/);
  // Unreleased never shows up as a version, so the website is the same with or without it.
  assert.deepEqual(parseChangelog(log).map(n => n.version), ["0.3.0"]);
});
