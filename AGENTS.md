# Strandivo: guide for coding agents

Strandivo is a free (GPL-3.0) desktop app for plasmid maps, sequence editing, primers and
sequence verification. It is a Tauri v2 app: a TypeScript interface (Vite, no UI
framework) over a small Rust shell and a dependency-free Rust core. Users are biologists,
mostly on Mac and Windows; Linux builds too, and it is where CI runs. Priorities: map and
editing, then sequence verification, then primers, then cloning simulation. `README.md`
describes the app for users, and `CONTRIBUTING.md` how people take part and who maintains
it.

**Keep this file true.** A change that makes something here wrong updates it in the same
commit. Write down what the code can't tell you (conventions, decisions, traps), not what
it can (lists of files or features). The same goes for the guides below. CI checks that
every path in backticks in them exists; write paths from the repository's root.

## Guides for each area

The rest of the guide is split by area, so an agent reads only what its task needs. Before
changing code in an area, read its guide; their rules are as binding as this file's.

- Reads, clones, mutations, translation of reads and the Reads tab: `docs/agents/reads.md`.
- Primers, primer pairs, mutagenesis primers, the primer library and the PCR product
  dialog with its cycling program: `docs/agents/primers.md`.
- Protein regions and UniProt: `docs/agents/proteins.md`.
- Anything the app sends or fetches, updates, feedback, crash reports, usage statistics and
  the welcome window: `docs/agents/updates-and-reports.md`.
- Installers, releases, the update key and the website: `docs/agents/releases.md`.
- Long-read alignment, feature detection and the parts catalog: `crates/seqcore/AGENTS.md`.
- The Workers behind `updates.strandivo.com` and `feedback.strandivo.com`:
  `services/AGENTS.md`.

A guide in a code folder has a `CLAUDE.md` beside it, so Claude Code loads it on its own
when it reads files there; the ones in `docs/agents/` are read when the task needs them.

## How the code is organised

- `src/main.ts` decides what a window shows: the main window (`src/mainWindow.ts`),
  Settings (`src/settingsWindow.ts`), the primer library (`src/libraryWindow.ts`) or the
  enzyme library (`src/enzymeLibraryWindow.ts`).
- `src/mainWindow.ts` is the one main window: an app bar with Home (`src/home.ts`, the
  construct library) and a tab per open file, the window title, keys, native menu, dropped
  files and closing. It passes what is meant for a file to that file's tab.
- `src/doc/document.ts` builds an open file's tab (`openDocument`): toolbar with five views
  (Map, Sequence, Primers, Reads, Info), outline on the left, inspector on the right, status
  bar. It also owns saving, the `command()` handler (menus and shortcuts) and the test hook.
- `src/doc/store.ts` holds the document: immutable `SeqData` snapshots, the selection and
  undo history. Views get a `DocContext` (`src/doc/context.ts`) and subscribe to changes.
- `src/views/` has one class per part of the window (map, sequence, primers, reads with its
  canvas trace view, outline, inspector, search). Each builds its own DOM or SVG. Every
  simulated gel is laid out by `gelLayout` (`src/lib/gel.ts`): `src/views/gelDraw.ts` draws
  the Digest dialog's lanes and the PCR product's own, with the ladder they share, and
  either gel can also be saved as an image; the printable PCR plan draws the same layout
  in paper colours (`docs/agents/primers.md` says how).
- `src/lib/` is pure logic with unit tests: the sequence model and edits
  (`src/lib/seqdata.ts`), primers and Tm, enzymes, primer design, PCR products, primer
  lists, alignment layout, codon effects, construct summaries for Home, cloning simulation
  (`src/lib/cloning.ts`), mutagenesis primers (`src/lib/mutagenesis.ts`), ORFs
  (`src/lib/orfs.ts`), digests and gels (`src/lib/gel.ts`).
  No DOM here, so `npm test` can run it in plain Node.
- `src/sanger/readSet.ts` loads reads, groups them into clones, has them aligned and
  summarises the results.
- `src/platform.ts` is the only code that talks to the shell, with plain-browser fallbacks.
  Alignment and detection try, in order, a test's hook if the page defines one, the shell,
  then the core in a worker if the page has one.
- The browser version (`docs/web-version-plan.md`) is the same interface built with
  `--mode web` into `dist-web`: `index.html` then loads `src/web.ts`, which hands
  `src/platform.ts` the core compiled to WebAssembly, run in a Web Worker
  (`src/core/worker.ts`). Only `src/web.ts` imports it, so `npm run build`, which Tauri
  runs, never needs Rust's WebAssembly target or holds the worker; keep it that way.
  There is no menu bar there, so the app bar gets a menu button (`src/views/appMenu.ts`)
  with the native menu's items, listed again in `src/lib/appMenu.ts`. It goes on
  Cloudflare Pages only when a release is published (`.github/workflows/web.yml`; a
  release candidate goes to a preview address), so it and the installers are always the
  same version, and its headers, the Content Security Policy among them, are
  `public-web/_headers`, which only that build copies. A page left open across a
  deployment asks for files the new one doesn't have, which the strip under the app bar
  turns into "Reload" (`offerReload` in `src/updates.ts`).
- `src-tauri/src/lib.rs`: windows, native menus, file associations, file commands, listing
  the library's folders. Its alignment and detection commands hand typed requests to
  `crates/seqcore-json/`.
- `crates/seqcore-json/` is what the interface sees of the core: the requests and
  responses of alignment and detection, with their JSON field names, and `align_json` and
  `detect_json` for callers that pass strings. The shell uses it and so does the
  WebAssembly build, so the two can't disagree about a field. It needs serde, which is why
  it is not part of `crates/seqcore/`.
- `crates/seqcore-wasm/` is the core for the browser version: `seqcore-json`'s strings
  passed through linear memory, with no `wasm-bindgen`; an answer is its length, then its
  bytes. A panic traps, so `src/core/instance.ts` starts a fresh instance for the next
  request, having been handed the panic's message by a hook just before.
- `crates/seqcore/`: .ab1 reading, quality trimming, seeded Smith-Waterman-Gotoh
  alignment, alignment of long reads along a chain of seeds, difference calling and each
  clone's consensus (`crates/seqcore/src/consensus.rs`), the catalog of common plasmid
  parts (`crates/seqcore/src/parts.rs`) and the search that finds them in a sequence
  (`crates/seqcore/src/annotate.rs`). No dependencies; tested against `testdata/`.

## Conventions

- **DNA letters**. Keep imported sequence text intact for saving. In DNA analysis,
  read U as T on either strand, as paste and the Rust core do. Use `asDna` to keep
  case or `dnaUpper` for comparisons (`src/lib/dna.ts`). The shared complement
  functions keep IUPAC ambiguity codes. An ambiguous codon still translates to X.
- **Coordinates** are 0-based and inclusive. On a circular sequence a range with
  `start > end` crosses the origin; every function on ranges must handle that. The
  interface shows positions 1-based. `rangeWithin` checks which bases a range covers, so
  a whole circle contains every range. Use `withinOrderedSpan` when the ends matter,
  such as for a region that must fit between the two ends of a CDS.
  A feature in parts on a linear sequence is the
  exception: its `start` is its first part's and its `end` its last part's, so one that
  crossed the origin before Make linear, or a file's `join(301..366,1..4)`, has
  `start > end` while its `locations` are ordered and in range. Its parts are what it
  covers: don't put its coordinates in order, which would make it a different feature, and
  write one, in a file or in code, as ordered parts in the order it reads. On a linear
  sequence, edit the parts separately. Passing an inverted range to delete, clip or
  replace bases throws a `RangeError`.
- **Edits** go through `store.apply(next, label, selection?, key?)` with a new `SeqData`;
  never change `store.data` or arrays it holds in place. Steps with the same `key` within
  1.5 s merge into one undo step (typing a note, dragging a primer's or region's end).
  Info's lab fields share that history through `store.setLabFields`. Keep them separate
  from sequence data so typing in Info does not invalidate alignments or copy lab notes
  to new products. A save records both snapshots before waiting for the write.
  Views compare data by reference, so the same goes for read results: replace lists, don't
  mutate them.
- **Replacing bases** is not a deletion and then an insertion, which left new bases at an
  annotation's edge outside it (`replaceRange` in `src/lib/seqdata.ts`). As many bases as
  were selected move nothing. Otherwise, annotation by annotation (features, primers,
  protein regions): one holding the whole selection holds the new bases; one inside a
  larger selection goes; the rest move with their bases. New bases at an edge, inserted
  there or replacing bases an annotation crosses the edge of, belong to neither side
  unless the user chose one (`EdgeSide`), as which side they belong to can't be known:
  `"before"` gives them to the features and regions before the edge, `"after"` to those
  after it, and otherwise each keeps only its own bases. A primer never takes them, as its
  bases are the oligo's.
- **Edits to bases from the keyboard** wait in a card (`src/views/editCard.ts`) instead of
  happening at once, so a region never takes or loses bases unseen and a stray key deletes
  nothing: bases typed or pasted at the cursor or over a selection, Backspace or Delete at
  the cursor (one more base struck through with each press; typing then replaces them),
  and Delete or Cut with bases selected, where a second press deletes them unless bases
  were typed into the card. Enter makes the edit as one undo step and Esc leaves the
  sequence as it is, silently unless a Cut already copied the bases. The card shows how many bases for how many (green when they match),
  each CDS's protein change and frameshift, and what holds, loses or goes without the new
  bases (`describeEdit` in `src/lib/baseEdit.ts`); at an edge it asks which side takes new
  bases, Neither unless Tab changes it. Anything else done meanwhile (a click elsewhere, a
  key that moves the selection, another edit) closes it and says so, offering the edit
  while the sequence is unchanged. It is not a dialog: it belongs to the selection and
  must leave the keyboard with the sequence, which sends it keys. What the user chose on
  purpose stays at once: Delete bases from a right-click or the inspector (which says when
  it shifts a CDS's frame, `deleteAtOnce` in `src/lib/deletion.ts`), picked codons and
  Use read base.
- **Features in parts** (exons, SnapGene segments) keep their parts in `locations`, in the
  order they read, with `start`/`end` the first part's start and the last part's end (which
  spans them unless they run backwards, see Coordinates); every edit maps each part.
  GenBank "source" features live in `SeqData.sources`: never shown, but edited along with
  the sequence and saved. When editing endpoints in the inspector, keep the declared
  order. An ordinary trim can leave just one part. For a join across the origin, move
  the outer ends only if the same part or gap still crosses it. Refuse an edit that
  cannot be mapped rather than silently merging the parts.
- **Reading a CDS** starts at its first whole codon, not its first base: a partial one from a
  database says so with GenBank's `/codon_start`, kept in the feature's notes. Anything that
  translates, numbers residues or maps them back to bases walks `codingPositions`
  (`src/lib/genetics.ts`), never `featurePositions`, which is every base the feature covers.
  A piece cut from a molecule (a digest fragment, a PCR product, an assembly's trimmed
  overhang) keeps the codons its CDS had: it is cut with `clipRange` (`src/lib/seqdata.ts`),
  which moves `/codon_start`, where `deleteRange`, the user's own deletion, leaves it alone
  (the edit card says what a deletion does to a frame). `withoutStaleTranslations` then drops
  a `/translation` the file brought once the CDS's whole codons are not the ones it was
  written for, and nothing replaces it: one made here would follow display settings such as
  amber suppression and read as if the file had said it.
- **Where things go**: the app bar holds what is about the app (Home, a tab per open file,
  Report a bug and Send feedback, the primer and enzyme libraries, Settings and, in a
  browser, the menu); the bar under it is the file's own (its five views,
  search, editing tools, and each side panel's button on its own side, with split view
  beside the views it shows). Views show the document (Map, Sequence, Primers, Reads, Info), and
  there are five; a task with a start and an end (design primers, a PCR product, adding
  from the library) is a dialog (`openDialog` in `src/ui/modal.ts`, see
  `src/views/primerDialogs.ts`); so is a closer look at one thing too big for the
  inspector, such as a primer (`src/views/primerDialog.ts`: creating, editing or
  duplicating a primer with live double-stranded context, end dragging,
  restriction-site/codon/tag insertion from `src/lib/primerInsert.ts`, binding-site
  switcher and live checks, opened from `Edit primer…`, `Duplicate primer…`, a
  double-click on a primer, `Add by sequence…`, or `⌘R`/`⇧⌘R` on desktop), a protein (`src/views/proteinDialog.ts`: its figure, numbered sequence
  and properties) and a restriction enzyme (`src/views/enzymeDialog.ts`: its cut on both
  strands, suppliers, isoschizomers and sites), opened from its section there, its
  right-click menu, or a double-click on the thing itself on the map or in the Sequence
  tab (a CDS's arc, name or regions, or an ORF: `proteinAt`; a cut site; a primer), never on bases
  or on the amino acids that codons are picked by (`docs/enzyme-data-plan.md` says why). The inspector keeps that thing's summary and
  actions, and there is one such dialog per kind of thing, not one per section: a second
  wish grows the first.
  Something not tied to one file gets its own window, like
  Settings and the libraries (in a browser, which can't open windows reliably, the main
  window shows them over its tabs: `showWindowsInPage`), or lives on Home; the inspector shows only what is
  selected. This keeps windows from getting crowded. Settings has a tab per kind of setting
  (`src/lib/settingsTabs.ts`), opening at the one last shown: a new setting goes in the tab
  of its kind, and a link to a setting from elsewhere opens Settings at its tab
  (`openSettings(tab)`, which reaches a Settings window already open or still starting as
  the Enzyme Library's sections do). On the map, what is drawn is chosen
  from the chips and the menus beside them (Cut sites, Regions), and Export image at the
  end of that row copies or saves it; the floating bar only moves the drawing (rotate,
  zoom, label size).
- **Cloning** works on fragments (`src/lib/cloning.ts`): a linear `SeqData` holding every
  base on either strand, written as the top strand, plus each end (blunt, 5′ or 3′
  overhang). Two ends ligate when kind and bases match and every base is A, C, G or T (an
  unknown base is never evidence of a join; Golden Gate refuses such an overhang before
  matching any); joining writes the shared bases
  once and maps both pieces' annotations onto them. A digest fragment opened as a
  document keeps its ends in the sequence model. Lengths shown for the fragment use its
  top strand, which is also the strand written to FASTA: the dialog's fragment pickers
  give its range and size with `fragmentExtent`, never the stored length, which adds the
  bases of a staggered end. GenBank keeps the bases of both
  ends and stores end and methylation information in comments. The dialog
  (`src/views/cloningDialog.ts`) takes the open file as the vector and
  other open files (`DocContext.otherSequences`) as inserts; products open as new unsaved
  tabs (`DocContext.openNew`), which count as edited until saved. Gibson and In-Fusion
  find an overlap the neighbours already share only up to 200 bases (`OVERLAP_SEARCH_MAX`)
  and say so when they report none. Golden Gate offers a product only if one circle uses
  every selected part, and names the parts a circle forms without, one witness found by
  its bounded search, not a claim about all circles. Pieces that share a name get
  distinct primer names (`docs/agents/primers.md`).
- **Selection** changes go through `store.select(…, source)`; `source` names the view that
  made it, so that view can skip scrolling to itself.
  Separate codons can be picked with ⌘/Ctrl in either sequence panel. A selection has
  `ranges` and a null `range` while it covers separate stretches: use `selectedRanges`
  and `selectedBases` in `src/lib/selection.ts`, never a span covering the gaps. Commands
  that need one continuous stretch must require one. Codon picks and their Shift anchor
  live in the store so both panels share them; ordinary selections clear them.
- **Delete with something clicked** (a feature, primer, protein region, cut site or ORF)
  first deletes that thing, or for a cut site or ORF only drops it from the selection, and
  leaves its bases selected; the next press opens the card for deleting the bases, and one
  more deletes them (`src/lib/deletion.ts`). A
  view that gets a Delete key keeps to this, as one press used to take a feature's bases
  along when the user meant the feature.
- **Messages** (`toast` in `src/ui/dom.ts`) are for what the user can't see happen: side
  effects, work finishing, errors, not an edit that shows where they are looking. One about
  an edit goes through `ctx.noteEdit`, which adds Undo while that edit is the last one. An
  edit to bases that removes a feature or primer whole is reported by the document itself
  (`lostWith`), so a call site needs no message for that.
- **Picked enzymes** (`src/lib/enzymePick.ts`, `src/doc/pickEnzyme.ts`): ⌘-click (Ctrl-click
  outside macOS, where Ctrl-click is a right-click) on a cut site in the map, the Sequence
  tab or the outline picks its enzyme for a digest; the selection keeps them in `enzymes`
  (two or more), and any other selection drops them. Enzymes are picked, not sites, as a
  digest uses every site. Every site of a picked enzyme, or of the selected site's enzyme,
  is marked, so a dual cutter shows where else it cuts. A right-click on one of their sites
  keeps the pick and digests with them all.
- **The map's sliders**: the rotation is the file's own, kept by path in local storage
  (`src/mapRotations.ts`), since a plasmid's best angle depends on its contents; an
  unsaved file's is kept once it is saved. Label size is a setting, the same for every
  file. Zoom is kept by nothing: every map opens fitted to the window, as a zoom without
  the place zoomed into would open a file on an arbitrary part of its map.
- **Clicks on the map**: a press on empty space places the cursor only near the drawn
  sequence (`nearTrack` in `src/views/mapView.ts`: the circle's ring or the linear map's
  tracks, give or take 12 px on screen); further away it clears the selection, as the far
  corners name no base. A right-click there, or on the name in the middle, is about the
  whole sequence (Rename sequence…). That name is the sequence's, not the file's, and a
  double-click edits it in place, timed on presses, as the map captures the pointer.
- **Resizable parts** of a window use `splitter` (`src/ui/splitter.ts`): drag, arrow keys,
  double-click to reset or fit. The caller limits the size and keeps it in local storage
  for the whole app, not per file, like the alignment's names column. The side panels'
  two widths (`src/panelWidths.ts`) are CSS variables on the page, so every open file
  follows a change; the left one is the outline's and the Reads tab list's, each keeping
  its own default until resized.
- **The inspector's sections fold**: a section with a heading is a `foldSection`
  (`src/views/inspector.ts`), folded or opened by clicking the heading. The choice is kept
  per kind of section for the whole app, not per file, in local storage
  (`src/inspectorFolds.ts`). Long ones seldom wanted at a glance (a CDS's translation, its
  qualifiers, what lies inside a feature) start folded. A section nobody has touched
  follows its default, which can depend on what is shown: the list under a protein's
  diagram opens when its names don't fit. A feature's type, strand and location are
  summarised in the header and edited together under Edit feature. Folding never hides
  a warning or the current selection's identity.
- **Canvases** never take the full height of what they draw: the alignment's reads draw
  only the rows near the pane, as a canvas above 268 million pixels draws blank in WebKit
  (the Mac app) and a plate of traces would take hundreds of megabytes.
- **Map labels** say what they name by their colour, font and leader: a feature's name on a
  tint of its colour (solid leader), a primer's after an arrow pointing its way (dashed), an
  enzyme's in small grey monospace with no mark (dotted), darker when it cuts once. Marks on
  enzymes were tried and made the map busy; their positions are in the tooltip and outline.
  The one exception (Nov 2026) is a site Dam or Dcm methylation blocks: a small
  superscript "m" after its name, in the same grey, and a dashed tick, measured as part of
  the name. Only the few blocked sites get it, and a site that looks like a clean unique
  cutter but won't cut is worth one (`docs/enzyme-data-plan.md` says why this mark).
  Protein regions are stripes in their colours along the outer edge of their CDS, inside
  it, which otherwise stays as it is (`docs/agents/proteins.md` says why). Their names are
  plain, regular-weight grey with a light solid leader, after a small square of the
  region's colour. Unlike enzymes, regions all got a mark (Nov 2026): a protein's many small
  regions fan their leaders out, and names were hard to match to them. Hovering a region's
  stripe or name highlights its pieces and outlines the owning CDS without changing
  selection. Hover and selection keep region text at its measured weight, so names never
  widen into their neighbours.
  On the linear map, label rows are placed independently of the marks
  (`src/lib/linearMapLabels.ts`). Short features and protein regions share the room
  below their lane, primers get arrow lanes based on their binding spans, and cut ticks
  stay next to the backbone. A displaced name has a leader from its mark. Leave room
  for the leaders that have yet to reach their labels, including where several marks
  share a position.
  Linear cut ticks within a pixel of the first tick in their group share a count.
  Each tick keeps its own coordinate, and the count opens a list whose rows select
  or pick a single site just as its map label would. Grouping follows the drawing's
  scale, so sites gain individual names as soon as the ticks can be told apart.
- **Images** of a gel or a map are copied or saved by `src/views/imageExport.ts`, as the
  protein schematic is: Copy image, Save as PNG… and Save as SVG…. The view draws its
  figure anew for it, never from the one on screen, so nothing picked, hovered or faded
  comes along (the map draws into a `Drawing` it then drops, with buttons over the drawing,
  such as the linear map's counts of crowded cut sites, drawn into the SVG instead);
  it is drawn off screen in the light theme, fitted to what it covers, and each shape is
  given its computed style as attributes of its own, so the SVG keeps its text as text, in
  whatever fonts are installed where it is opened. It was checked in browsers and macOS
  Quick Look only: editors such as Illustrator, Inkscape and PowerPoint substitute fonts
  and differ in `dominant-baseline` and `textPath`, so don't promise more until one is tried.
  The PNG is painted from that SVG shape by shape on a canvas (about 3,000 pixels
  across, marked with its resolution), as the Content Security Policy loads no image that
  isn't one of the app's files, and copying has to happen within the click. A view that
  draws something it can't paint yet (a gradient, a mask, a filter, a nested `<svg>`)
  adds it there. As its background may be transparent, an image cuts shapes out rather
  than covering them in the page's colour (the map's introns). The whole map is the image,
  whatever the zoom: the linear map is drawn 1,200 pixels wide for it.
- **Sortable tables** use `sortHeader` (`src/ui/sortHead.ts`) and `src/lib/tableSort.ts`,
  each keeping its sort in local storage. A column sorts its useful way first (newest,
  most clones, worst status). Where the table's own order means something, as in the
  Clones table, which follows the list of reads, a third click goes back to it.
- **Right-click menus**: `src/lib/contextMenu.ts` decides what each menu offers (as data,
  unit-tested) and `src/doc/contextMenu.ts` runs it with the inspector's and toolbar's own
  functions. A view selects what was clicked first (`menuTargetAt`), then calls
  `ctx.contextMenu`; the Primers tab's sequence panel selects bases the same way as the
  Sequence tab. The Reads tab's menus (`readsMenu`) are about reads, not the document, so
  its view runs them. The app shows native menus (`showContextMenu` in `src/platform.ts`);
  the web view's own menu (Reload, Look Up…) is turned off outside text fields.
- Views draw only when visible (`setVisible`) and only what is on screen.
- **Files** are read and written with TeselaGen's bio-parsers (`src/doc/fileio.ts`);
  `src/doc/convert.ts` turns them into `SeqData` and back, keeping fields we don't model
  in `raw`. SnapGene `.dna` is read but saved as GenBank. Lab fields from the Info tab live
  in GenBank COMMENT lines (`src/lib/labinfo.ts`). So does a sequence's name with spaces,
  as the LOCUS line holds them as underscores; it is read back only while that line still
  matches it, so a rename made in another program wins (`src/lib/sequenceName.ts`).
- **Annotations across the origin** are saved as ordered joins (`partsOut` in
  `src/doc/convert.ts`): a feature, source or primer with `start > end` is written as
  `join(301..366,1..4)`, and `complement(join(…))` on the other strand, whether or not its
  sequence is circular, as `301..4` is no range in GenBank. On input, `join(complement(B),complement(A))`
  means `complement(join(A,B))`. Normalize that form before the parser can merge parts
  across the origin. Never sort them by position. Older files with `301..4` still open
  and are saved as joins from then on. Both topology controls use the same document action and `withTopology`
  (`src/lib/seqdata.ts`). Make linear opens the circle with `linearize` so what crossed
  the origin keeps all its bases as ordered parts. A primer whose site crosses the origin
  is left out, with a message and Undo; what should become of it is undecided. Make circular changes only the
  topology and drops the fragment's ends; it does not simulate ligation.
- **Paths in a browser are keys** (`src/webFiles.ts`), written like paths so the code keeps
  working on strings: `web:<id>/<name>` for a file the browser gave a handle to (kept in
  IndexedDB, so it lasts between visits), `web:<id>/<folder>/<path>` for one in a folder
  added to Home (the folder's handle is kept; a file picked from inside it gets this key
  too, so it is one file wherever it was opened from), and `upload:<n>/<name>` for one
  without a handle (its bytes in memory, for the visit; `keyLasts` is false). `readFile`,
  `saveText`, `chooseSavePath` and `listSequenceFiles` in `src/platform.ts` resolve them;
  anything else is a URL. Only a handle can be written over (`canSaveInPlace`), so
  elsewhere Save is Save As and a save is a download. Show a key with `shownPath` (its
  place in its folder, or its name), never the key itself. Nothing that lasts (recent
  files, remembered reads, Home's cache and notes) keeps an `upload:` key. Map rotation
  and dismissing the detection offer stay in page memory for uploads, since a reload can
  give the same key to a different file. A browser may
  ask again before a kept handle is read, and lets a page ask only from a click, so Home
  offers "Allow access…" for such a folder and a file's remembered reads wait behind a
  strip (`filesNeedingAccess`); code that reads kept keys without a click must check
  first. In a check file, keys in one folder are relative paths and other keys are bare
  names, and a check's files that can't be reached are chosen and matched by name.
- **Styles**: design tokens are CSS variables in `src/styles.css`; document styles are
  `sv-*` classes in `src/doc/document.css`, the app bar's and Home's in `src/mainWindow.css`.
  Older `ps-*` classes remain for the Settings and Info screens. Colours are tokens: a theme
  is one block of them in `src/styles.css`, named by `data-theme`, and every theme block
  names the same tokens; outside the blocks the CSS uses no colour literals. The themes are
  listed in `src/lib/themes.ts`, and Settings' Appearance stores one's name or "system".
  `src/themeBoot.ts`, a plain script in `<head>` (a module can run after the first paint),
  sets the theme before anything is drawn; `src/theme.ts` keeps it to Settings and the
  system. CSS follows by itself, but a canvas reads its colours as it draws, so it redraws on
  `onThemeChanged`. The gel and what is saved or copied as an image (the protein figure, a
  gel, a map) keep their own colours in every theme. `src/lib/themes.test.ts` holds every block it finds
  to this, with a short list of allowed literals, each with its reason, and every theme's
  text tokens to WCAG AA on their backgrounds: fix a token that fails, never the bar.
- **Interface text** is plain and short, sentence case, says what happens ("Add reads…",
  "Use read base"), with ranges as 1,700–2,400 and an ellipsis on commands that open a
  dialog. Write like a colleague in the lab, using standard everyday and wet-lab words
  ("identifies you", not "tells you apart"; "Crash details", not "Why it quit"; "5′
  overhang", "co-migrate"). Keep dialog subtitles, Settings hints and empty states to one
  sentence (about 15–20 words); if a control's label already says what it does, leave the
  hint out. Don't add reassurances the UI already shows ("Nothing is added until you choose
  it" when there is a Cancel button, "Undo to bring it back" on routine delete toasts, or
  "Shown below when ticked" next to a checkbox), don't explain how to use nearby controls
  or what to do with a standard exported file (like a TSV), and state privacy or local
  processing as plain fact once where relevant rather than repeating it across screens. New
  screens follow the ones there are: their spacing, `sv-*` components and the design tokens
  in `src/styles.css`.
- **Commits**: Conventional Commits (`feat(scope): summary` and a short body saying what
  and why), one logical change each. Use the repository’s configured Git identity for
  both author and committer. Add AI attribution to commit metadata or trailers, such as
  `Co-authored-by`, only when the user explicitly asks. Never rewrite pushed commits.
- **What's new**: a pull request that changes something users notice adds a bullet under
  `## Unreleased` in `CHANGELOG.md`, in the same plain words as the bullets of past
  releases: what they can do now, not how the code does it. Fixes users would notice count;
  refactors, tests, CI and docs don't. The section is what a release's notes are made
  from, so a change left out of it is a change nobody hears about.
- **Licence headers**: every `.ts`, `.mjs`, `.css`, `.rs` and `.sh` file starts with the
  copyright and `SPDX-License-Identifier: GPL-3.0-or-later` lines (`CONTRIBUTING.md`),
  checked by `.github/scripts/check-headers.sh`. A new file copies them from any other.

## Checking work

- `npm test` (unit tests in `src/lib/`), `npm run typecheck`, `npm run build`. Among them,
  `src/lib/themes.test.ts` reads the stylesheets: a colour written outside the token blocks,
  a token one theme lacks or text too faint on its background fails it.
- `cd crates/seqcore && cargo test --release` for the alignment core, and the same in
  `crates/seqcore-json/` for the JSON it answers with and `crates/seqcore-wasm/` for its
  buffers; `cargo test --lib` in `src-tauri/` for the shell's own (the crash hook, usage
  events, app data, the files PDF export writes).
- `npm run build:web` builds the browser version into `dist-web`, and `npm run dev:web`
  serves it with live reload; both need `rustup target add wasm32-unknown-unknown` once.
  They build the core first (`tools/build-wasm.mjs`), which fails above 512 KB and runs the
  module in Node through `src/core/instance.ts`, the worker's own code. Node only strips
  types there, so that file uses only syntax that can be erased: no parameter properties,
  enums or namespaces.
- `node tools/build-catalog.mjs` rebuilds the parts catalog. It needs the network, so it
  is not part of `npm run check` and is never run by the app or CI; commit the curated
  list and the regenerated catalog together. `node tools/build-enzymes.mjs` likewise
  rebuilds the enzymes from REBASE; check the diff of `src/lib/rebaseEnzymes.ts`.
- `node tools/build-icon.mjs` draws the app icon and writes every file made from it: the
  PNGs, `src-tauri/icons/icon.ico` and `src-tauri/icons/icon.icns`, and the website's icon
  and favicon. Change the drawing there, never the images (the SVGs beside them are its
  output too). Sizes of 32 px and under get a plainer drawing, as the full one blurs. It
  needs macOS for the .icns.
- `npm run check` runs all of the above, the agent guides' path check, a syntax check of
  the e2e scripts and clippy: what CI
  checks except the e2e, in a minute or two. Run it before every push where Rust is
  installed; CI stays the final word and the only place the e2e runs. A change to nothing
  but docs, Markdown, the website or `CITATION.cff` needs only `npm run check:quick` (the
  guide's paths, the licence headers and the website's security.txt, in seconds), as CI
  then runs only that too.
- In a browser, `npm run dev` (or any static server on the built `dist` folder) shows Home,
  and opens a file in a tab with `?open=<path or URL>`. Reads only align there if the page
  defines `window.__strandivoAlign` (returning `{ reads, clones }` as the core does), or
  in the browser version (`npm run dev:web`), whose worker aligns them for real;
  `node e2e/web.mjs --serve` serves `dist-web` and `testdata/` as its e2e does. Home
  lists folders if the page defines `window.__strandivoListFolder` (see
  `src/platform.ts`), and in Chrome and Edge through the folder's handle; in the app Rust
  does both. A
  UniProt is asked for real unless the page defines `window.__strandivoUniprot`, which e2e
  tests do, in the app too. A
  right-click menu is drawn in the page there, or handed to `window.__strandivoMenu` if
  defined, which is how e2e tests pick items (WebDriver can't click native menus). So is
  what Save as… would write, to `window.__strandivoSave`, as WebDriver can't answer the
  app's save dialog either (`window.__strandivoSavePath` returns a real path on disk when
  the test wants the file written and reopened).
- **Checks** (`.github/workflows/checks.yml`) runs on every pull request and push to
  `main`, on Linux. Windows runs clippy and the shell tests too, including file replacement
  under a lock. That compiles WebView2's PDF export without running the native print engine.
  macOS's own code compiles only on a Mac, so build there after changing it. It skips a change to only docs, Markdown, the website or
  `CITATION.cff` (its `paths-ignore`; keep the two lists, and the rule above, the same).
  The guide and header checks run apart, on every change
  (`.github/workflows/quick-checks.yml`), as a docs change is what breaks the guide's
  paths. Checks itself runs tests, type check, clippy, a debug build, then `e2e/run.mjs` clicks
  through the real app with WebDriver and pushes screenshots and a report to the `e2e-results`
  branch (for a pull request from a fork, whose token can't push, they are the run's artifact). The
  branch holds whichever run finished last; two runs racing to push it retry, and a push that still
  fails is a warning, not a failure. Add an e2e check when you add something users do. It drives
  the window through `window.__strandivo`: the main window's own actions (open, tabs, Home's
  folders, `saveSettings`) plus those of the file in the current tab (store, `command()`, adding
  reads, saving and `saveCheck` without a file dialog). The save dialog, printing and PDF export
  are stood in for by `window.__strandivoSavePath`, `__strandivoPrint` and `__strandivoSavePdf`
  (`src/platform.ts`), which check what the page hands over, not the native engines. When
  `__strandivoSavePath` is set, it answers the save dialog and `__strandivoSave` (above) isn't
  asked. It runs a debug build, where Ctrl+Shift+I opens WebKitGTK's inspector over part of the
  window for the rest of the run, even sent from a script and cancelled by the page, so it never
  sends that key;
  `documentShortcut` in `src/lib/shortcuts.ts` is unit-tested instead. At its end it switches to
  Dark through `saveSettings` and takes `13-dark-*` screenshots of the map, sequence, reads and
  a dialog: look at them after a change to colours, as no test sees what reads badly. Then
  `e2e/web.mjs` clicks through the browser version in headless Chrome with no hooks, so alignment
  and detection run in the worker, and checks the worker answers after a panic (`trapCore`), then
  its menu, keys, opening, saving and dropping files, Home's folders, and reads and checks
  remembered across a reload. It serves the build with the headers it is deployed with, and fails
  if the Content Security Policy blocked anything along the way. Its file pickers are stood in for
  with files in the page's private file system, whose handles are real, and then taken away to
  check Safari's and Firefox's way (a file input, downloads); its screenshots and report go in a
  `web` folder beside the app's.
- Steps run through `.github/scripts/run.sh`, which repeats a failing step's output as an
  annotation, readable with `gh api repos/<owner>/<repo>/check-runs/<job id>/annotations`.
  The manual **Diagnostics** workflow runs any command on any OS and posts its output the
  same way; delete any branch it pushes afterwards.
- From a cloud session the npm and crates registries may be blocked: Rust in `src-tauri/`
  then only compiles in CI, and CI is the final word.

## Decisions (and why)

- **Own views instead of TeselaGen's Open Vector Editor** (removed Oct 2026): we needed
  control over editing, selection and undo, and it cut the window's code from 4.1 MB to
  0.7 MB.
- **ORFs are found, not stored**: worked out from the sequence on every change (cached in
  `src/doc/analysis.ts`, like cut sites) and never saved; "Add as feature" turns one into a
  CDS that is. In each frame an ORF starts at the first start codon after a stop, so
  shorter ORFs nested in the same frame aren't shown, as SnapGene does. A selected ORF is
  a `Focus` of kind `"orf"` with id `<strand>:<start codon position>`.
- **Digest sizes are top-strand lengths**, so a plasmid's fragments add up to its length;
  `Fragment.data` also holds the overhang bases (`fragmentSize` in `src/lib/gel.ts`).
- **Tabs by default, split view optional**: one big view at a time was preferred.
- **One window, a tab per file** (Oct 2026), replacing a window per file, so the window
  stays tidy as features are added. The shell sends every file to open to the main window;
  until its page asks for its files (`window_info`), they wait in a queue, so none is lost
  while it loads. Side-by-side files in two windows are not possible yet.
- **The construct library** (Home) lists folders the user adds; their files stay where they
  are. The folders, what was read from each file (read again only when its size or date
  changes) and the notes typed on Home are kept by the app (`src/constructLibrary.ts`),
  so a note never changes a file. The Info tab's Notes field, which is in the file, shows
  when no note was typed on Home.
- **Cloning products open as unsaved tabs**, not files, so trying a variant costs nothing.
  Gibson splits a missing overlap between two amplified neighbours
  (NEBuilder's way); In-Fusion puts all 15 bases on the insert's primers (Takara's).
- **Read alignment in Rust** (`crates/seqcore/`), so it is fast and testable on its own.
- **A protein's mass and ε280** are worked out as ExPASy ProtParam does
  (`src/lib/proteinProperties.ts`, tested against its answers), so numbers can be checked
  there: average residue masses plus a water, and Pace et al. (1995) for ε280 (5500 per
  Trp, 1490 per Tyr, 125 per pair of Cys). Both coefficients show once there are two Cys,
  as which applies depends on where the protein folds. The protein ends at its first stop,
  and an unknown residue (X) leaves both numbers out rather than guess. DNA's extinction
  coefficients are left for later, by choice.
- **Tm**: SantaLucia 1998 with primer3's default conditions by default, so numbers match
  primer3. Settings can choose Breslauer 1986 (primer3's older method), the Wallace rule or
  a basic GC formula, and the conditions. Each window applies the choice with `useTmSettings`
  (`src/main.ts`), so `meltingTemp` without arguments follows it; tests pass settings.
- **NEB polymerases** (Nov 2026): the "neb" Tm method gives NEB's Tm Calculator's numbers
  for a polymerase chosen in Settings (`src/lib/polymerases.ts`), as people compare with
  it and primer3's conditions come out 3–8 °C below its Q5. The PCR product dialog has a
  polymerase menu of its own, starting as Settings have it (Q5 under another Tm method),
  and always works its Tms, annealing temperature and cycling program in NEB's way for the
  one picked, as only NEB's calculator has a rule for each polymerase to follow. It says
  whenever that differs from Settings (a user of another Tm method sees its Tms differ from
  the Primers tab's) and offers to make it the Tm method for the whole app
  (`withNebPolymerase`). The program (`src/lib/pcrProgram.ts`) follows NEB's own protocol
  for the polymerase (`src/lib/pcrProtocols.ts`, tested): a polymerase whose protocol has
  not been read has none, and the dialog says so rather than guess. Users may edit the
  generated program; custom values are labelled and keep the source they started from.
  Changing inputs offers regeneration without overwriting edits. The polymerases and
  rules started from polymerase-tm (MIT), whose numbers were in part wrong, so every salt
  and rule was fitted to NEB's own Tm API instead and `src/lib/polymerases.test.ts` keeps
  its answers: change them only from new answers of that API. The app never asks NEB: Tm
  is worked out here, as sequences stay on the computer. Ta comes from the same bases as
  the Tms (`tmBases`), as Vent's rule depends on their length. NEB rounds Ta to 0.1 °C,
  then its calculator to a whole degree; rounding once gives a different degree near a
  half.
- **Amber suppression** (TAG read as Q, for phage display in TG1 or XL1-Blue) is a setting
  applied the same way (`useAmberSuppression`), so everything that translates through
  `translateCodon` follows it. ORF stops get it in `OrfOptions`, and caches of
  translations must include it in their key. The Info tab's strain doesn't set it, though
  most cloning strains are suppressors: the strain says where the DNA was grown, not where
  a protein is made, so the field only mentions it.
- **Enzymes**: Common, Lab and My enzymes choose membership; a separate filter chooses
  unique 6+ cutters, unique, unique and dual, or every site. The common list
  (`src/lib/enzymes.ts`) is curated to avoid duplicate isoschizomers. Lab stock
  (`src/enzymeLibrary.ts`) and the independent personal list (`src/personalEnzymes.ts`)
  may name any enzyme REBASE lists as sold (`src/lib/rebaseEnzymes.ts`, built by
  `tools/build-enzymes.mjs`; sources, terms and what is left out in
  `docs/enzyme-data-plan.md`): Acc65I is not KpnI (same site, other ends), and Esp3I
  keeps its name. Lists mark the top strand's cut with ^ and Ns out to a cut past the
  site, with the ends beside it: C^CGC and GGTCTCN^NNNN, which REBASE writes CCGC(-3/-1)
  and GGTCTC(1/5), and GGATG(N)9^NNNN past five Ns (`enzymeCut`).
  Names reach analysis and reaction dialogs through `ViewOptions`, never a global; name
  arrays remain the same until membership changes, so editing a stock note redraws no
  map. Source and filter changes prune unavailable enzyme picks; drawing visibility is
  separate and the outline still lists sites when
  drawing is off. Digest and restriction cloning choose their own source, initially the
  document's, and keep already chosen reaction enzymes available through filter changes.
  Product names are user text, never read for recognition or reaction conditions.
  Which sites Dam or Dcm methylation blocks follows the file's Info tab Host / strain
  (`ViewOptions.methylation`, from `hostMethylation` in `src/lib/methylation.ts`; blank is
  assumed dam⁺ dcm⁺) and is predicted site by site, from the bases around each; a blocked
  site is still listed and drawn but isn't a cut (`CutSite.cuts` against `sites`), and a
  PCR product is unmethylated. Caches of sites and digests key on `methylationKey`.
  A cut counts only where the digest makes one (`completeLinearCuts`): both strands'
  boundaries on the molecule and past a linear fragment's overhangs (`SeqData.ends`). So a
  site cut at the very end, or inside an overhang, is a site with no cut, and one of an
  enzyme that cuts both sides (BcgI) counts each cut it makes. `selectSites` counts them
  that way for the map, the outline and the unique filters, which therefore agree with
  the Digest dialog (`reactionCounts`); there is still one marker for each recognition, and
  the cached list also keys on the fragment's valid ends.
  Both lists are kept by the shell (`src-tauri/src/app_data.rs`, which writes only the
  files it names), with browser storage in the web version. A saved list keeps names
  this version doesn't know, leaving them off the map. An unreadable file blocks writes
  until a new list is started with the old file kept beside it. Lab imports, unlike saved
  lists, reject unknown names as a whole. The Enzyme Library opens to a requested section
  through a pending shell request listened for before it is read, so a request isn't lost
  while the window starts.
- **Bases in upper case** by default; Settings can show them as in the file.

## Traps

- **Desktop file access**: keep the application permissions in `src-tauri/permissions/windows.toml`
  and grant them by local webview label in `src-tauri/capabilities/`. Only Main takes
  paths from the page, including paths kept for Save, recent files, Home and reads.
  Each library opens its picker and reads or writes the selection in one shell call
  (`src-tauri/src/library_files.rs`). Keep file paths and general event emission out of
  the secondary windows. Settings and primer changes use fixed notifications so only
  the shell can send menu and file-open events. Test the resolved permissions in
  `src-tauri/src/lib.rs` when adding a command or a window.
- **Printing from WKWebView** (macOS) must run modally for its window
  (`runOperationModalForWindow`, as wry's Print… and `src-tauri/src/pdf_macos.rs` do): the
  blocking `runOperation` wrote blank pages without end in a test program; the likely cause
  is that the web process draws them while the main thread waits.
- **Content Security Policy** (`csp` and `devCsp` in `src-tauri/tauri.conf.json`): scripts
  only from the app's own files, so no inline `<script>`, `on…` attributes, `javascript:`
  links or `eval`. Inline styles are allowed, as `style` attributes are used throughout;
  Tauri is told not to add nonces to `style-src` (`dangerousDisableAssetCspModification`),
  as a nonce there turns `'unsafe-inline'` off. An address the app talks to goes into
  `connect-src` in both policies, or the shell blocks it, and into the browser version's
  (`public-web/_headers`), which is its privacy promise, and `docs/privacy.md`, in the
  same pull request; `src/lib/csp.test.ts` holds the two builds' policies to each other,
  where they differ only as the builds do. Text from files reaches the page
  only as text: `h()` in `src/ui/dom.ts` can't set HTML, and `innerHTML` is for constant
  markup only. Code scanning (CodeQL) looks for this on every pull request.
- **Undo can arrive twice**: the page sees ⌘Z/Ctrl+Z and so does the native menu item,
  in either order depending on the platform. `fromMenu` in `src/doc/document.ts` skips a
  menu command the page just handled. Keep that in mind when adding shortcuts.
- **Menu keys on Windows**: WebView2 keeps the keys pressed in the page, so the native
  menu's accelerators never fire there. Outside macOS every window passes a menu item's
  key on to the shell (`MENU_KEYS` in `src/lib/shortcuts.ts`, `menu_shortcut` in
  `src-tauri/src/lib.rs`), which runs it once even where the menu hears it too. A new
  accelerator goes in that list as well, or in `DOCUMENT_KEYS` beside it when the open
  file handles the key itself, as with Undo, Select All and Invert Selection; a unit test
  reads the menu to check.
- **Keys a browser keeps**: ⌘N, ⌘W, ⌘T and ⌘1–⌘9 (Ctrl elsewhere) never reach the page,
  ⇧⌘R reloads, Safari's ⌥⌘W closes the other tabs, Ctrl+Shift+I opens developer tools
  outside a Mac and Chrome's ⇧⌘I emails the page. So in a browser New Sequence is
  ⌥⌘N and some items have no key (`WEB_SHORTCUTS` in `src/lib/shortcuts.ts`). Tooltips and
  the menu show a key with `shortcutHint` or `shortcutFor`, which give the one that works
  where the user is, never a hard-coded one.
- **A new native menu item** goes in `src/lib/appMenu.ts` too, or the browser has no way
  to it; a unit test compares the two lists' ids and labels.
- **Title bars follow the page's theme only because the page says so**
  (`src-tauri/src/appearance.rs`): `src/theme.ts` tells the shell light, dark or "follow the
  system" (from the theme block's `color-scheme`) and its background, and the shell keeps it
  in app data, so the next launch opens windows in it before any page has loaded. Build
  every window through `app_window` in `src-tauri/src/lib.rs`, which applies it, or it opens
  white. With System the shell must set no theme: the page sees the system's mode only
  through `prefers-color-scheme`, which a theme set on the window overrides. On Windows the
  menu library draws the menu bar by hand, and once turned it light again when another
  window opened; check there after changing how windows are built or themed.
- **macOS title bar**: the main window uses an overlay title bar, so the app bar is the drag
  area (`data-tauri-drag-region="deep"`; buttons and fields are excluded automatically).
  Mark other controls in it with `data-tauri-drag-region="false"`, as the file tabs are. On
  Mac, `sv-mac-titlebar` leaves room for the window buttons.
- **Only the current tab is in the page**: other files' views are taken out (`setActive`),
  so `document.querySelector` in tests finds the current file's elements. A document must
  not measure or draw while inactive, and anything it subscribes to outside itself
  (settings, the primer library) must be undone in `dispose`, or closed tabs leak. A
  dialog for a file belongs to its tab: open it with `ctx.openDialog` (`DocContext`), which
  closes it, as Cancel does, when the tab closes or another becomes current; the plain
  `openDialog` is for what no file owns (welcome, updates, feedback).
- **The inspector rebuilds on every change**, so a field edited live (a primer's sequence)
  would lose focus to its own edit: mark it `data-keep` and `render()` in
  `src/views/inspector.ts` moves focus, caret and unapplied keystrokes to the new one.
- **Hidden views** have zero size: measure and draw when they become visible.
- **`ch` units follow each element's own font**: a label in a smaller font placed with
  `left: 40ch` lands somewhere else than the bases. Rows of bases place things by the
  measured base width in pixels (`src/views/primerContext.ts`) or correct for the font
  (the ruler in `src/views/sequenceView.ts`).
- **Cut sites** are updated around each edit (`rescanSites` in `src/lib/enzymes.ts`), not
  searched again, so typing stays fast in long sequences. A randomised test compares the
  result with a full search; keep it passing if you touch either. The search is TeselaGen's,
  which sees an enzyme's cut after its site only and leaves out a site whose cut is off a
  linear end, so `selectSites` looks again in the stretches by each end for an enzyme that
  cuts both sides, whose cut before its site may be on the sequence; it never changes what
  `rescanSites` keeps.
- **SnapGene files** need fixing up after the generic parser (`src/doc/fileio.ts` with
  `src/lib/snapgene.ts`): it skips primers (whose binding sites, unlike features, are
  0-based), and it keeps a feature's `type="gap"` segments (introns) as parts of it.
  The gap flags follow the file's feature and segment order. When upgrading the parser,
  compare imported parts with the original XML. Two features can have the same span
  and segment coordinates but different gaps (`src/lib/saving.test.ts`).
- **GenBank qualifier values** are put right after the generic parser and written by us
  (`src/lib/genbankQualifiers.ts`, called from `src/doc/fileio.ts`): it cut a value at its
  first quote, joined wrapped lines with no space, and wrote values wrapped mid-word with
  quotes not doubled. Features are matched to the file's table by their first and last
  base. Lines join with a space, as GenBank's do, except in `/translation` and the app's
  own `/strandivo_…` values, which have no spaces of their own and are cut to the width,
  but never beside a space of the value or between the two quotes of a doubled one (a
  region's name or kind such as "Signal peptide" must come back whole, and reading trims
  every line and takes a quote ending a line as the value's end), and in files
  the generic writer saved (Strandivo up to 0.4.0-rc.1), whose values it cut mid-word:
  each feature starts with a quoted `/label` and every wrapped line is 79 columns. So our
  writer never fills a wrapped line to the 79th column; keep it that way.
- **Saving** must not lose anything: `src/lib/saving.test.ts` saves and reopens every file
  in `testdata/`, also after edits. Add a file there when you meet one that breaks.
  Desktop documents and images get a fresh temporary file beside the destination for
  every write. Sync and close it before replacement. Never reuse an existing temporary
  file, even one that looks like a previous attempt.
- **HTTPS in the shell**: reqwest is built without a TLS provider (the updater's
  `rustls-no-provider`) and panics building a client until one is installed, and release
  builds abort on a panic. `install_tls_provider` in `src-tauri/src/lib.rs` runs first in
  `run()`; call it too before building a client anywhere else. 0.3.0 crashed this way, as
  only release builds had the statistics key, so no test or e2e run ever built that
  client: code that only a release reaches needs a unit test of its own, and a try in a
  development build given the key or in a release candidate.
- Files in `testdata/` have their own licences, listed in `testdata/README.md`.
