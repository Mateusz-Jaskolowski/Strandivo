# Installers, releases and the website: guide for coding agents

Read this before building installers, making a release, touching the update key or the
release workflows, or changing the website (`site/`, `tools/site/`,
`tools/build-site.mjs`).

**Keep this guide true** (and `AGENTS.md`'s rules apply here too): a change that makes
something here wrong updates it in the same commit. Paths are from the repository's root,
and CI checks that they exist.

- Installers (`.github/workflows/build.yml`) are built for a version tag, which also drafts a
  release, or when a maintainer runs the workflow; not on every push, as a full set takes
  most of an hour. Both use `.github/actions/build-app/action.yml`. A tag's builds are
  signed and make the update files; a manual run's are not
  (`src-tauri/tauri.unsigned.conf.json`, which `npm run app:build` uses too, since a build
  with update files stops when there is no key). The Tauri packages in `package.json`
  follow the crates in `src-tauri/Cargo.lock`, and change only with them: a plugin
  (`@tauri-apps/plugin-dialog`) is pinned to its crate's exact version, as Tauri can change
  a plugin in a patch release, and `@tauri-apps/api` and `@tauri-apps/cli` stay on the
  `tauri` crate's minor version. The Tauri CLI refuses to build when a package's minor
  version differs from its crate's, and a CLI left to float changes the installers unseen.
- Use `npm ci` for a clean install, as the checks, installers and web build do. Commit
  `package-lock.json` with any dependency change. If the lockfile needs replacing, generate
  it without `node_modules` present so npm includes native packages for the other platforms.
  The release script updates both copies of the app version in the lockfile without
  resolving dependencies again.
- **Releases and the update key**: the key that signs updates is a secret of the `release`
  environment only (`v*` tags may use it, a maintainer approves each run, and the "Protect
  release tags" ruleset lets only admins create, move or delete `v*` tags). Never give it
  to `.github/workflows/checks.yml`, a `pull_request_target` workflow or a manual run, and
  keep the release jobs' third-party actions pinned to commits, as they run beside it.
  `.github/CODEOWNERS` names who reviews what runs beside it or reaches users without a
  release (the site, the updates Worker); a new file of that kind goes in it too.
  Losing the key strands every install: it is backed up outside GitHub. To release, write
  the short notes the app shows (two or three plain sentences) as the first paragraph of
  Unreleased in `CHANGELOG.md`, above its bullets, then run `npm run release <x.y.z>` on
  an up-to-date main (`tools/release.mjs`): it renames Unreleased to the version with a new
  empty one above, sets the version (`tools/set-version.mjs`, also `npm run version`),
  rebuilds the site, commits on `chore/release-<x.y.z>` and opens the pull request. Once
  that is merged, `npm run release:tag` checks main as the release build will, pushes
  the `v<x.y.z>` tag on it and follows the release to the end (`npm run release:follow`
  picks it up again after Ctrl+C or a failure): it asks the maintainer at the terminal to
  approve the build, checks the draft and asks again before publishing it. Both yeses go
  through the maintainer's own `gh` login, and without a terminal it never gives them, so
  an agent can follow a release but not approve or publish one; keep it that way, and
  never keep a token that could. The build itself checks, before drafting, that every
  update verifies against `UPDATE_KEY` (`.github/scripts/release.mjs`, with
  `.github/scripts/minisign.mjs`, which checks signatures as the updater does), the key
  every installed copy holds: a test holds `src-tauri/tauri.conf.json` to it, as changing
  that key would strand every copy. Once published, "Check the release"
  (`.github/workflows/after-release.yml`, running `.github/scripts/published.mjs`) checks
  it from outside: the files again, GitHub's record of how each was built, that installed
  copies are offered it (or, for a candidate, only those with preview updates on: their
  feed must offer it or something newer, and the others' a release), the Download page and
  What's new, and the browser version's deployment. It asks the updates Worker only with
  HEAD, as a GET counts as an installed copy checking for updates; a HEAD names the version
  a feed offers in a header (`VERSION_HEADER` in `services/updates/src/index.mjs`), so the
  Worker must be deployed before a release is checked.
  Publishing also deploys the browser version (`.github/workflows/web.yml`) to
  Cloudflare Pages, in the project `strandivo-app`: a release to `app.strandivo.com`, a
  pre-release to the preview address `next.strandivo-app.pages.dev`, never a merge to
  main. Its token, account id and statistics key are in the `web` environment; never give
  them to another workflow. Re-running a release's run of it deploys that release again,
  and running it by hand on a branch deploys a preview of that branch (main's is
  `main-preview`). Until the browser version is announced, Cloudflare Access keeps every
  address of the project behind a sign-in (`docs/web-version-plan.md`, part 6).
  A minor release is first tried as a **release candidate** (`npm run release 0.4.0-rc.1`):
  the same steps, but Unreleased stays as it is and gives the candidate its notes
  (`releaseNotesFor` in `src/lib/changelog.ts`), and its build drafts a pre-release. GitHub
  never makes a pre-release "latest", which is what the updates Worker's stable feed and the
  Download page follow, so a candidate reaches only people who download it and copies with
  Include preview updates on, which ask the Worker's preview feed; the website shows
  sections only, so it never lists one. Since those copies get it as soon as it is
  published, `npm run release:follow` asks before publishing a candidate as it does a
  release, so an agent can follow one but never publish it. 0.3.0 is why candidates
  exist: its crash happened only in a signed build, the one thing nothing ran before users
  had it. Use the candidate for a day with statistics on.
  Whoever prepares a candidate also writes a list of things to try by hand and opens an
  issue "Try <version>" with it as a task list, labelled `release-candidate` and linking
  the release pull request. The list covers only what CI can't check, for what changed
  since the last release: what runs only in a signed build, native code on systems CI
  doesn't run, what a person has to look at (dark mode, layout, printing) and fixes for
  reported bugs (ask the reporter to try again). Each item says what to do and what you
  should see. A later candidate's issue covers what changed since the previous candidate,
  plus anything left unticked. Before the release itself, every candidate's issue is
  closed: each item ticked, or its problem moved to an issue of its own.
  `npm run release:tag` holds to this: it won't tag a release, though it will a
  candidate, while an issue labelled `release-candidate` is open, and names them. It
  only reads issues, never closes one, and stops if it can't read them.
  Tagging stays a person's step: an Actions token that could push `v*` tags would get
  round the ruleset that keeps them to admins. `check-version` in
  `.github/scripts/release.mjs` fails a tag that disagrees with the app version in npm,
  Cargo or Tauri, or has no notes. `latest-json` writes the manifest from the `.sig` files the builds
  made, and the section becomes the release's text. `name-files` gives each file its
  published name first (`RELEASE_FILES`): the system in words people use
  (`Strandivo_Mac_Intel.dmg`, not the build's x64) and no version, so a release lists each
  installer once and the website's Download page links to
  `releases/latest/download/…`, the newest published release, with no change per release. The script reads the changelog with
  `src/lib/changelog.ts`, so it runs with `--experimental-strip-types`. A release's
  section written by hand needs `npm run site` too, or the quick checks fail.
- **Attestations**: after drafting, a tag's run has GitHub sign a record of the commit and
  run that built each published file (the `attest` job), which `gh attestation verify`
  checks and the Download page explains. It signs the fingerprints the release job took of
  the renamed files, in a job of its own with nothing but GitHub's own action: any step of
  a job allowed an `id-token` could sign any file as built by us, so never give one to a
  job running a third-party action. Its failure doesn't stop the draft; re-run it before
  publishing, or that release's files can't be checked. Immutable releases (a repository
  setting) lock a published release's files and tag, and `gh release verify-asset`
  checks a file against it: a broken installer then needs a new version, never a
  replaced file.
- **The website**, `strandivo.com`, is the plain files in `site/` on Cloudflare Pages (a
  project named `strandivo`), with no build step, so its Content Security Policy
  (`site/_headers`) allows only its own images, stylesheet and one script,
  `site/download.js`, which puts the visitor's own system's download first. That script
  only shows what the page already holds, hidden: without it every download shows, and it
  sends and stores nothing (the Privacy page says so; keep both true). A browser can't
  tell an Apple silicon Mac from an Intel one, so Macs get Apple silicon first, with Intel
  just under it. Its colours copy the
  app's tokens, as the site can't load `src/styles.css`. Its pages are written by
  `tools/build-site.mjs` (`npm run site`) and committed: What's new from `CHANGELOG.md`,
  Privacy from `docs/privacy.md`, and Home, Download and the 404 page from
  `tools/site/`, each with the same header and footer. Edit those, never the HTML in
  `site/`; the quick checks fail when the two differ. `docs/privacy.md` is the one list of
  what the app sends, so whatever makes the app send something new changes it in the same
  PR. Its Markdown is a small subset (headings, paragraphs, `-` lists, links, `code`,
  bold), and the generator fails on anything else rather than show it wrong; links may
  only be https, mail or the site's own. Cloudflare builds it from this repository, but
  only for a push that changes something in `site/` (the project's build watch paths, a
  dashboard setting): on `main` it goes live, and other branches get a preview address.
  Other pushes, the e2e-results branch's included, show as skipped. The project is
  connected to GitHub, so never deploy it with wrangler, which would be overwritten by
  the next push. Cloudflare's
  email obfuscation rewrites addresses on the proxied domain (not on `pages.dev`) into
  a script the policy blocks, so a page's body sits inside `<!--email_off-->` comments;
  a new page needs them too, or its addresses read "[email protected]".
  `site/.well-known/security.txt` repeats `SECURITY.md` for scanners, and its `Expires`
  must be moved on by hand each year: `.github/scripts/check-security-txt.mjs` fails the
  quick checks from 30 days before it.
