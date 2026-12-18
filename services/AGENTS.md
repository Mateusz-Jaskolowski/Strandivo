# Workers: guide for coding agents

The Cloudflare Workers that every installed copy talks to. How the app side of updates and
feedback works is in `docs/agents/updates-and-reports.md`.

**Keep this guide true** (and `AGENTS.md`'s rules apply here too): a change that makes
something here wrong updates it in the same commit. Paths are from the repository's root,
and CI checks that they exist.

- **`updates.strandivo.com`** is built into every copy (`plugins.updater` in
  `src-tauri/tauri.conf.json`), so it must never change; the Worker behind it
  (`services/updates/`) hands over the published release's latest.json at `/latest.json`,
  or 204 for no update when there is none. `/preview.json`, asked by copies with preview
  updates on, hands over the newest published release candidate's instead when it is
  newer: it finds candidates in GitHub's public feed of releases (`releases.atom`), which
  never lists a draft and, unlike GitHub's API, needs no token and isn't held to the API's
  60 requests an hour per address, which a Worker shares with others. It falls back to
  the release whenever a candidate can't be had. It orders versions with `compareVersions` from `src/lib/changelog.ts`,
  which it bundles, so a change there is deployed here too. Both answer a HEAD as a GET,
  without the body or the count, with the offered version in a header for the release
  checks. The app's version, OS and processor come in the query, and
  each check adds one to a row for its day, version, OS and processor in a D1 database
  (`services/updates/schema.sql`), as known words or "other": that count of copies in use
  is what tells how far the opt-in statistics speak for everyone. The Worker keeps nothing
  else and logs nothing. Deploy it with
  `npx wrangler@4 deploy --config services/updates/wrangler.toml`.
- **`feedback.strandivo.com`** is built into every copy from the release that adds it (`FEEDBACK_URL` in
  `src/platform.ts`), so it must keep answering. Its Worker (`services/feedback/`) files
  issues as a GitHub App's bot, so they don't show the maintainer as their author: for
  each report it signs a JSON Web Token with the App's private key (RS256, WebCrypto,
  which takes only PKCS#8, so GitHub's PKCS#1 key is wrapped in code) and swaps it for an
  installation token narrowed to this repository's issues. With no logs to look in, a
  report GitHub turns down gets the maintainer an email with GitHub's reason and nothing
  from the report (`failureEmail`). Enforce `MAX_BYTES` on the incoming stream before
  parsing JSON or counting a report. Content-Length alone cannot enforce the limit.
  As anyone can send reports, a D1 database
  (`services/feedback/schema.sql`) keeps two numbers a day, reports and refusals, and
  nothing else. Past `DAILY_REPORTS` reports less refusals, the Worker answers 503 and
  emails the maintainer when the day fills (`limitEmail`); past `DAILY_FAILURES` refusals
  it stops asking GitHub until midnight and answers 502. A report takes its place before
  GitHub is asked and a refusal gives it back, so reports sent together can't pass the
  limit: never count after GitHub answers. If GitHub makes the issue but its answer is an
  error or is lost, that counts as a refusal too, so such a day can file more than
  `DAILY_REPORTS`. A report turned away keeps its place and refusals are never taken back
  during the day, so either limit can close a day early (the feedback README says how to
  reopen it). Only the day's first refusal is emailed. It answers 503, not 429, as every
  copy reads 429 as "wait a minute" but shows any other answer's reason as it is. If the
  database fails, reports go through as before it. The App's three secrets and the
  maintainer's address are Worker secrets, never in the repository; its README says how
  to set them up. Deploy it with
  `npx wrangler@4 deploy --config services/feedback/wrangler.toml`.
