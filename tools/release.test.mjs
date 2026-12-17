// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jobProgress, openCandidatesProblem, publishArgs, pullRequestBody, wrap } from "./release.mjs";
import { setVersion } from "./set-version.mjs";
import { versionProblems, versions } from "../.github/scripts/release.mjs";

const versionFiles = ["package.json", "package-lock.json", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock"];

function versionFixture(t) {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "strandivo-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of versionFiles) cpSync(join(repo, f), join(dir, f));
  return dir;
}

test("the pull request quotes the short notes and says what comes next", () => {
  const body = pullRequestBody("0.3.0", { summary: "Faster maps.", details: "- Labels." });
  assert.match(body, /^> Faster maps\.$/m);
  assert.match(body, /^- Labels\.$/m);
  assert.match(body, /npm run release:tag/);
  assert.match(body, /asks you to publish it\.$/);
  // A candidate reaches copies with preview updates on, once a maintainer says to publish it.
  const candidate = pullRequestBody("0.4.0-rc.1", { summary: "Faster maps.", details: "" });
  assert.match(candidate, /pre-release: the Download page skips it, and updates offer it only to copies with Include preview updates on\./);
  assert.match(candidate, /asks you to publish it as a pre-release, which copies with preview updates on are offered at once/);
});

test("a release candidate's version is set from Unreleased's notes", t => {
  const dir = versionFixture(t);
  writeFileSync(join(dir, "CHANGELOG.md"), "## Unreleased\n\n## 9.8.7\n\nOld.\n");
  assert.throws(() => setVersion(dir, "9.9.0-rc.1"), /Unreleased's/);
  writeFileSync(join(dir, "CHANGELOG.md"), "## Unreleased\n\nNew things.\n\n## 9.8.7\n\nOld.\n");
  setVersion(dir, "9.9.0-rc.1");
  assert.deepEqual(versionProblems("v9.9.0-rc.1", versions(dir)), []);
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, "9.9.0-rc.1");
  // The release itself still needs its own section.
  assert.throws(() => setVersion(dir, "9.9.0"), /"## 9\.9\.0" section/);
});

test("a release updates all version files without changing dependencies and requires notes", t => {
  const dir = versionFixture(t);
  const lockPath = join(dir, "package-lock.json");
  const expected = JSON.parse(readFileSync(lockPath, "utf8"));
  writeFileSync(join(dir, "CHANGELOG.md"), "## 9.8.7\n\nNotes.\n");
  assert.throws(() => setVersion(dir, "9.8.8"), /Write 9\.8\.8's notes/);
  assert.deepEqual(setVersion(dir, "9.8.7").sort(), versionFiles.toSorted());
  // Setting it again changes nothing and doesn't fail.
  setVersion(dir, "9.8.7");
  expected.version = "9.8.7";
  expected.packages[""].version = "9.8.7";
  assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), expected);
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, "9.8.7");
  assert.equal(JSON.parse(readFileSync(join(dir, "src-tauri/tauri.conf.json"), "utf8")).version, "9.8.7");
  assert.match(readFileSync(join(dir, "src-tauri/Cargo.toml"), "utf8"), /^\[package\][^[]*?^version = "9\.8\.7"/m);
  assert.match(readFileSync(join(dir, "src-tauri/Cargo.lock"), "utf8"), /name = "strandivo"\nversion = "9\.8\.7"/);
});

test("a stale version in either part of the npm lockfile blocks a release tag", t => {
  const dir = versionFixture(t);
  const lockPath = join(dir, "package-lock.json");
  const original = JSON.parse(readFileSync(lockPath, "utf8"));
  for (const entry of [original, original.packages[""]]) {
    const current = entry.version;
    entry.version = "0.0.0-stale";
    writeFileSync(lockPath, JSON.stringify(original));
    const problems = versionProblems(`v${current}`, versions(dir));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /package-lock\.json.*0\.0\.0-stale/);
    entry.version = current;
  }
});

test("a commit's body is wrapped at spaces", () => {
  assert.equal(wrap("one two three", 7), "one two\nthree");
  assert.ok(wrap("word ".repeat(40)).split("\n").every(l => l.length <= 72));
});

test("publishing makes a release latest, and a candidate stays a pre-release", () => {
  assert.deepEqual(publishArgs("0.5.0"), ["release", "edit", "v0.5.0", "--draft=false", "--latest"]);
  // GitHub never makes a pre-release latest, so only the preview feed offers a candidate.
  assert.deepEqual(publishArgs("0.5.0-rc.1"), ["release", "edit", "v0.5.0-rc.1", "--draft=false"]);
});

test("a release waits for every candidate's issue to be closed, and names those still open", () => {
  const open = [
    { number: 164, title: "Try 0.6.0-rc.1", url: "https://github.com/o/r/issues/164" },
    { number: 170, title: "Try 0.6.0-rc.2", url: "https://github.com/o/r/issues/170" }
  ];
  const problem = openCandidatesProblem("0.6.0", () => open);
  assert.match(problem, /before releasing 0\.6\.0/);
  assert.match(problem, /^ {2}#164 Try 0\.6\.0-rc\.1 \(https:\/\/github\.com\/o\/r\/issues\/164\)$/m);
  assert.match(problem, /^ {2}#170 Try 0\.6\.0-rc\.2 /m);
  assert.equal(openCandidatesProblem("0.6.0", () => []), null);
  // A candidate is tagged whatever is open, and doesn't ask.
  assert.equal(openCandidatesProblem("0.6.0-rc.2", () => assert.fail("a candidate read the issues")), null);
});

test("a release stops when the candidates' issues can't be read", () => {
  const failed = openCandidatesProblem("0.6.0", () => { throw new Error("gh: HTTP 401: Bad credentials"); });
  assert.match(failed, /^Couldn't read which release-candidate issues are open, so 0\.6\.0 isn't tagged:/);
  assert.match(failed, /Bad credentials/);
  assert.match(openCandidatesProblem("0.6.0", () => ({ message: "Not Found" })), /^Couldn't read/);
});

test("a build's progress counts its finished jobs", () => {
  const jobs = [{ status: "completed" }, { status: "completed" }, { status: "in_progress" }, { status: "waiting" }];
  assert.equal(jobProgress(jobs), "2 of 4 jobs done");
});
