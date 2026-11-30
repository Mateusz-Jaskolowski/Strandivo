// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// updates.strandivo.com: what an installed copy asks once a day for the latest version.
// /latest.json hands over latest.json from the newest published GitHub release, so the
// address built into every copy stays ours while the files can live anywhere. /preview.json,
// asked by copies with Include preview updates on, hands over a newer published release
// candidate's instead, if there is one. The app adds its version, OS and processor to the
// query; part 5 of docs/updates-feedback-usage-plan.md counts those per day (a row per day,
// version, OS and processor, holding a number), and nothing else is kept: no address, no
// identifier. Logging is off (wrangler.toml).

import { compareVersions, isPrerelease } from "../../../src/lib/changelog.ts";

const REPO = "https://github.com/Mateusz-Jaskolowski/Strandivo";
export const LATEST = `${REPO}/releases/latest/download/latest.json`;
/**
 * GitHub's public feed of the newest releases. It lists published releases and
 * pre-releases, never a draft, and unlike GitHub's API it needs no token and isn't held to
 * the API's 60 requests an hour per address, which a Worker shares with others.
 */
export const RELEASES_FEED = `${REPO}/releases.atom`;
/** A release candidate's manifest, published with it as the release's is. */
export const candidateManifest = version => `${REPO}/releases/download/v${version}/latest.json`;

/** The answer's header naming the version it offers, so a HEAD, which isn't counted, can check it. */
export const VERSION_HEADER = "strandivo-version";

/** 204 tells the updater there is nothing to install; the copy keeps what it has. */
const noUpdate = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

const OSES = ["darwin", "windows", "linux"];
const ARCHES = ["aarch64", "x86_64", "i686", "armv7"];

/** What a check is counted as: only known words and a version's numbers, else "other". */
export function checkKey(url, now = new Date()) {
  const q = url.searchParams;
  const version = q.get("version") ?? "";
  return {
    day: now.toISOString().slice(0, 10),
    // A release, or a release candidate on the preview feed (0.7.0-rc.1).
    version: /^\d{1,3}\.\d{1,3}\.\d{1,3}(-rc\.\d{1,3})?$/.test(version) ? version : "other",
    os: OSES.includes(q.get("target")) ? q.get("target") : "other",
    arch: ARCHES.includes(q.get("arch")) ? q.get("arch") : "other"
  };
}

export const COUNT_SQL =
  "INSERT INTO checks (day, version, os, arch, n) VALUES (?1, ?2, ?3, ?4, 1) " +
  "ON CONFLICT (day, version, os, arch) DO UPDATE SET n = n + 1";

/** Adds one to the day's count; a failure is ignored, as an update check matters more. */
async function count(db, url) {
  if (!db) return;
  const k = checkKey(url);
  try {
    await db.prepare(COUNT_SQL).bind(k.day, k.version, k.os, k.arch).run();
  } catch {
    // Not counted.
  }
}

/**
 * The update manifest at `url`, or null if there is none or it isn't one: no release yet,
 * GitHub unreachable, or a file that isn't an update manifest. `version`: the one it must be.
 */
async function manifestAt(fetchUrl, url, version) {
  try {
    const res = await fetchUrl(url);
    if (!res.ok) return null;
    const m = await res.json();
    if (typeof m?.version !== "string" || !m.platforms || typeof m.platforms !== "object") return null;
    return version === undefined || m.version === version ? m : null;
  } catch {
    return null;
  }
}

/** The versions of the pre-releases in GitHub's feed of releases, from each entry's tag. */
export function candidatesIn(feed) {
  const versions = [];
  for (const [, entry] of feed.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const version = /<id>[^<]*\/v([^</]+)<\/id>/.exec(entry)?.[1];
    if (version && isPrerelease(version)) versions.push(version);
  }
  return versions;
}

/**
 * What the preview feed offers: the newest published release candidate if it is newer than
 * the release, else the release. A candidate that can't be had, or whose manifest isn't its
 * own, never takes the release's place.
 */
async function previewManifest(fetchUrl) {
  const [stable, newest] = await Promise.all([
    manifestAt(fetchUrl, LATEST),
    (async () => {
      try {
        const res = await fetchUrl(RELEASES_FEED);
        return res.ok ? candidatesIn(await res.text()).sort(compareVersions).pop() ?? null : null;
      } catch {
        return null;
      }
    })()
  ]);
  if (!newest || (stable && compareVersions(newest, stable.version) <= 0)) return stable;
  return (await manifestAt(fetchUrl, candidateManifest(newest), newest)) ?? stable;
}

const FEEDS = { "/latest.json": fetchUrl => manifestAt(fetchUrl, LATEST), "/preview.json": previewManifest };

export async function handle(
  request,
  fetchUrl = url => fetch(url, { redirect: "follow", cf: { cacheTtl: 300, cacheEverything: true } }),
  env = {},
  waitUntil = p => p
) {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Only GET is answered here.", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const feed = Object.hasOwn(FEEDS, url.pathname) ? FEEDS[url.pathname] : null;
  if (!feed) return new Response("Not found.", { status: 404 });
  // Counted after answering, so a slow database never slows a check down.
  if (request.method === "GET") waitUntil(count(env.CHECKS, url));

  // Nothing to offer: say there is no update rather than an error, so a copy never shows a
  // failure it can't fix.
  const manifest = await feed(fetchUrl);
  if (!manifest) return noUpdate();

  return new Response(request.method === "HEAD" ? null : JSON.stringify(manifest), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
      [VERSION_HEADER]: /^[0-9A-Za-z.-]{1,64}$/.test(manifest.version) ? manifest.version : "other"
    }
  });
}

export default { fetch: (request, env, ctx) => handle(request, undefined, env, p => ctx.waitUntil(p)) };
