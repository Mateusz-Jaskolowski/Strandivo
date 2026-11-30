// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// The updates Worker, with GitHub replaced by a stub. Run with: npm test
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { candidateManifest, candidatesIn, checkKey, COUNT_SQL, handle, LATEST, RELEASES_FEED, VERSION_HEADER } from "./src/index.mjs";

const manifest = { version: "0.2.0", notes: "", pub_date: "2026-11-06T10:00:00Z", platforms: { "darwin-aarch64": { signature: "s", url: "u" } } };
const ask = (path = "/latest.json?target=darwin&arch=aarch64&version=0.1.0", method = "GET") =>
  new Request(`https://updates.strandivo.com${path}`, { method });
/**
 * Addresses `github` was asked for besides the release's manifest. They are checked after
 * each test, as an assertion in the stub would throw into the Worker, which catches it.
 */
const strayAsks = [];
afterEach(() => assert.deepEqual(strayAsks.splice(0), [], "asked GitHub for more than the release's manifest"));
/** GitHub with the release's manifest alone. */
const github = (status, body) => async url => {
  if (url !== LATEST) {
    strayAsks.push(url);
    return new Response("Not Found", { status: 404 });
  }
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
};

test("hands over the latest release's manifest", async () => {
  const res = await handle(ask(), github(200, manifest));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  assert.equal(res.headers.get(VERSION_HEADER), "0.2.0");
  assert.deepEqual(await res.json(), manifest);
});

test("says there is no update when there is no release, an error or a bad file", async () => {
  for (const fetchLatest of [github(404, "Not Found"), github(500, "oops"), github(200, "<html>"), github(200, { hello: 1 }), async () => { throw new Error("offline"); }]) {
    const res = await handle(ask(), fetchLatest);
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
  }
});

test("answers only GET and HEAD on /latest.json and /preview.json", async () => {
  assert.equal((await handle(ask("/latest.json", "POST"), github(200, manifest))).status, 405);
  assert.equal((await handle(ask("/"), github(200, manifest))).status, 404);
  assert.equal((await handle(ask("/other.json"), github(200, manifest))).status, 404);
  assert.equal((await handle(ask("/toString"), github(200, manifest))).status, 404);
  const head = await handle(ask("/latest.json", "HEAD"), github(200, manifest));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get(VERSION_HEADER), "0.2.0");
  assert.equal(await head.text(), "");
});

// ---------- the preview feed ----------

const release = version => ({ ...manifest, version });
/** GitHub's feed of releases, newest first, as it writes it (notes cut short). */
const feedOf = (...versions) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com/Mateusz-Jaskolowski/Strandivo/releases</id>
  <link type="text/html" rel="alternate" href="https://github.com/Mateusz-Jaskolowski/Strandivo/releases"/>
  <title>Release notes from Strandivo</title>${versions.map(v => `
  <entry>
    <id>tag:github.com,2008:Repository/1447371377/v${v}</id>
    <link rel="alternate" type="text/html" href="https://github.com/Mateusz-Jaskolowski/Strandivo/releases/tag/v${v}"/>
    <title>v${v}</title>
    <content type="html">&lt;p&gt;Notes naming &lt;id&gt;tag:x/v9.9.9-rc.1&lt;/id&gt;.&lt;/p&gt;</content>
  </entry>`).join("")}
</feed>`;

/** GitHub with these files; anything else is missing. Records what was asked. */
function githubWith(files) {
  const asked = [];
  const fetchUrl = async url => {
    asked.push(url);
    const body = files[url];
    if (body instanceof Error) throw body;
    if (body === undefined) return new Response("Not Found", { status: 404 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  };
  return { asked, fetchUrl };
}
const preview = async (files, method = "GET") => {
  const gh = githubWith(files);
  const res = await handle(ask("/preview.json?target=darwin&arch=aarch64&version=0.6.0", method), gh.fetchUrl);
  return { res, asked: gh.asked, version: res.status === 200 ? res.headers.get(VERSION_HEADER) : null };
};

test("/latest.json offers the release alone, beside a newer release candidate", async () => {
  const files = { [LATEST]: release("0.6.0"), [RELEASES_FEED]: feedOf("0.7.0-rc.1", "0.6.0"), [candidateManifest("0.7.0-rc.1")]: release("0.7.0-rc.1") };
  const gh = githubWith(files);
  for (const method of ["GET", "HEAD"]) {
    const res = await handle(ask("/latest.json?target=darwin&arch=aarch64&version=0.5.0", method), gh.fetchUrl);
    assert.equal(res.status, 200, method);
    assert.equal(res.headers.get(VERSION_HEADER), "0.6.0", method);
    assert.equal(await res.text(), method === "GET" ? JSON.stringify(release("0.6.0")) : "");
  }
  // It never looks for candidates, and the same files give one on the preview feed.
  assert.deepEqual(gh.asked, [LATEST, LATEST]);
  assert.equal((await preview(files)).version, "0.7.0-rc.1");
});

test("GitHub's feed gives the versions of its pre-releases, from their tags alone", () => {
  assert.deepEqual(candidatesIn(feedOf("0.7.0-rc.2", "0.7.0-rc.1", "0.6.0", "0.6.0-rc.1")), ["0.7.0-rc.2", "0.7.0-rc.1", "0.6.0-rc.1"]);
  assert.deepEqual(candidatesIn(feedOf("0.6.0")), []);
  assert.deepEqual(candidatesIn("<html>Rate limited</html>"), []);
  assert.deepEqual(candidatesIn(feedOf("not a version-rc", "0.7.0-rc.1/../x")), []);
});

test("the preview feed offers a newer release candidate, then the next, then the release", async () => {
  const files = { [LATEST]: release("0.6.0"), [RELEASES_FEED]: feedOf("0.7.0-rc.1", "0.6.0"), [candidateManifest("0.7.0-rc.1")]: release("0.7.0-rc.1") };
  const first = await preview(files);
  assert.equal(first.version, "0.7.0-rc.1");
  assert.deepEqual(await first.res.json(), release("0.7.0-rc.1"));

  // A second candidate; the feed's order doesn't matter, versions do (rc.10 after rc.9).
  files[RELEASES_FEED] = feedOf("0.7.0-rc.9", "0.7.0-rc.10", "0.7.0-rc.1", "0.6.0");
  files[candidateManifest("0.7.0-rc.10")] = release("0.7.0-rc.10");
  assert.equal((await preview(files)).version, "0.7.0-rc.10");

  // The release itself: newer than every candidate of it, so the candidate isn't fetched.
  files[LATEST] = release("0.7.0");
  files[RELEASES_FEED] = feedOf("0.7.0", ...["0.7.0-rc.10", "0.7.0-rc.9", "0.7.0-rc.1"]);
  const final = await preview(files);
  assert.equal(final.version, "0.7.0");
  assert.ok(!final.asked.some(u => u.includes("/releases/download/")), final.asked.join(", "));

  // A newer release wins over an older candidate still in the feed.
  files[LATEST] = release("0.7.1");
  assert.equal((await preview(files)).version, "0.7.1");
});

test("a candidate that can't be had never takes the release's place", async () => {
  const base = { [LATEST]: release("0.6.0"), [RELEASES_FEED]: feedOf("0.7.0-rc.1", "0.6.0") };
  // Its manifest is missing, unreachable, not a manifest, or another version's.
  for (const own of [undefined, new Error("offline"), "<html>", { hello: 1 }, release("0.7.0-rc.2")]) {
    assert.equal((await preview({ ...base, [candidateManifest("0.7.0-rc.1")]: own })).version, "0.6.0", JSON.stringify(own ?? "missing"));
  }
  // The feed is down or isn't a feed: the release, as /latest.json gives it.
  for (const feed of [undefined, new Error("offline"), "<html>Too many requests</html>"]) {
    assert.equal((await preview({ [LATEST]: release("0.6.0"), [RELEASES_FEED]: feed })).version, "0.6.0");
  }
  // A draft is never in GitHub's public feed; one that is only a release's is no candidate.
  assert.equal((await preview({ ...base, [RELEASES_FEED]: feedOf("0.6.0") })).version, "0.6.0");
});

test("the preview feed offers a candidate with no release yet, and nothing when there is neither", async () => {
  const only = await preview({ [RELEASES_FEED]: feedOf("0.1.0-rc.1"), [candidateManifest("0.1.0-rc.1")]: release("0.1.0-rc.1") });
  assert.equal(only.version, "0.1.0-rc.1");
  const none = await preview({});
  assert.equal(none.res.status, 204);
  assert.equal(await none.res.text(), "");
});

test("a HEAD of the preview feed says which version it offers, without a body", async () => {
  const head = await preview({ [LATEST]: release("0.6.0"), [RELEASES_FEED]: feedOf("0.7.0-rc.1"), [candidateManifest("0.7.0-rc.1")]: release("0.7.0-rc.1") }, "HEAD");
  assert.equal(head.res.status, 200);
  assert.equal(head.version, "0.7.0-rc.1");
  assert.equal(await head.res.text(), "");
});

/** A stand-in for D1 that keeps the rows the SQL would. */
function fakeDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      assert.equal(sql, COUNT_SQL);
      return {
        bind: (...args) => ({
          run: async () => {
            const key = args.join("|");
            rows.set(key, (rows.get(key) ?? 0) + 1);
          }
        })
      };
    }
  };
}

test("counts checks per day, version, OS and processor, and nothing else", async () => {
  const db = fakeDb();
  const pending = [];
  const waitUntil = p => pending.push(p);
  await handle(ask(), github(200, manifest), { CHECKS: db }, waitUntil);
  await handle(ask(), github(404, "Not Found"), { CHECKS: db }, waitUntil);
  await handle(ask("/latest.json?target=windows&arch=x86_64&version=0.2.1"), github(200, manifest), { CHECKS: db }, waitUntil);
  // A check of the preview feed counts the same, a candidate's version included.
  await handle(ask("/preview.json?target=linux&arch=x86_64&version=0.7.0-rc.2"), async () => new Response("", { status: 404 }), { CHECKS: db }, waitUntil);
  // Whatever else a request carries is counted as "other", never kept as it came.
  await handle(ask("/latest.json?target=<script>&arch=pc&version=0.2.1-evil&user=anna"), github(200, manifest), { CHECKS: db }, waitUntil);
  // HEAD and other paths aren't checks.
  await handle(ask("/latest.json", "HEAD"), github(200, manifest), { CHECKS: db }, waitUntil);
  await handle(ask("/preview.json", "HEAD"), async () => new Response("", { status: 404 }), { CHECKS: db }, waitUntil);
  await handle(ask("/other"), github(200, manifest), { CHECKS: db }, waitUntil);
  await Promise.all(pending);
  const day = new Date().toISOString().slice(0, 10);
  assert.deepEqual(Object.fromEntries(db.rows), {
    [`${day}|0.1.0|darwin|aarch64`]: 2,
    [`${day}|0.2.1|windows|x86_64`]: 1,
    [`${day}|0.7.0-rc.2|linux|x86_64`]: 1,
    [`${day}|other|other|other`]: 1
  });
});

test("a check is answered even when it can't be counted", async () => {
  const broken = { prepare: () => ({ bind: () => ({ run: async () => { throw new Error("D1 down"); } }) }) };
  const pending = [];
  const res = await handle(ask(), github(200, manifest), { CHECKS: broken }, p => pending.push(p));
  assert.equal(res.status, 200);
  await Promise.all(pending);
  // And without a database at all, as before one was set up.
  assert.equal((await handle(ask(), github(200, manifest))).status, 200);
});

test("a check is counted as known words alone", () => {
  const k = checkKey(new URL("https://updates.strandivo.com/latest.json?target=linux&arch=x86_64&version=0.3.0"), new Date(Date.UTC(2026, 10, 6)));
  assert.deepEqual(k, { day: "2026-11-06", version: "0.3.0", os: "linux", arch: "x86_64" });
});
