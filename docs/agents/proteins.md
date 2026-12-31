# Protein regions and UniProt: guide for coding agents

Read this before changing a CDS's regions (transmembrane helices, domains, signal
peptides) or how they are fetched from UniProt (`src/lib/regions.ts`,
`src/lib/uniprot.ts`).

**Keep this guide true** (and `AGENTS.md`'s rules apply here too): a change that makes
something here wrong updates it in the same commit. Paths are from the repository's root,
and CI checks that they exist.

## Conventions

- **Regions of a protein** (`src/lib/regions.ts`): transmembrane helices, topological domains
  and signal peptides stay inside their CDS, in its `/strandivo_regions` qualifier, instead
  of being features: a membrane protein should stay one feature. So they are
  not `locations`, which say what the feature is made of and would be all that gets
  translated. They are numbered in residues of the CDS, so rotating, turning round and
  cloning need no code; only what changes the CDS's length or first base does (`carryRegions`):
  edits (from `mapAnnotations`), moving an end or turning it round in the inspector, and a
  fragment that opens a circle inside it (`unwrap` in `src/lib/cloning.ts`). A cut that
  takes a CDS's first bases (`clipRange`) moves its `/codon_start` first, so its regions are
  counted from the frame the gene keeps (`keepReadingFrame` in `src/lib/seqdata.ts`). Each
  region's bases go through an edit as a feature's do, so the rules for replacing bases (`AGENTS.md`)
  hold for regions too. A base typed or deleted at a time is a third of a residue, which
  rounding to residues would lose every time (three codons typed left everything
  downstream three residues off), so a region left between codons keeps its exact bases
  (`codingBases`, coding bases from 1, in the optional JSON) beside its nearest residues
  until it is back on whole ones. They count only while they round to its residues:
  anything that sets the residues alone (the region editor, a version that doesn't know
  them) makes them stale, and then the residues win. Each also keeps the
  entry's numbers, which can differ from the construct's in a fusion. The inspector
  browses regions in construct residues and labels the entry's coordinates separately.
  "Add as feature" makes a real one for files going to other software.
- **Manual regions** use the same storage as imported ones. Optional URL-encoded JSON
  after the original qualifier fields holds stable ids, colour, a parent id, a library
  design, the user's note (lines joined by line breaks) and, for a region between codons,
  its exact bases; keep reading the original
  four/five-field form. Keys this version doesn't know are kept in `more` and written
  back, so a field added later survives this version rewriting the CDS's regions. Versions
  up to 0.4.0 keep only what they know: they drop every note on a CDS when they rewrite
  its regions (an edit that changes its coding length or first base, adding, editing or
  removing a region, a UniProt import), though opening and saving keep them. Parent links describe nesting,
  never reading order or splicing. The region dialog requires a parent to contain its
  children; overlapping annotations can also be independent. Removing a parent promotes
  its children. Plain manual regions show the CDS's own residue numbers.
  Kind is descriptive, except signal/transit peptides keep their GenBank types on export;
  it never changes translation or marks a region as varying. Its native dropdown offers
  common categories and a custom value; preserve kinds imported from older files.
  Region names and custom kinds turn off spelling correction and capitalisation. A name or
  kind with spaces, such as "Signal peptide", comes back whole from a saved file wherever
  the qualifier's line is cut: the writer never cuts beside a space or between a doubled
  quote's two (`AGENTS.md`, GenBank qualifier values), which `src/lib/genbankQualifiers.test.ts`
  and `src/lib/saving.test.ts` hold.
- **New region colours** follow a coordinated palette within each CDS, starting with the
  colour nearest its displayed feature colour (`nextRegionColor`). Assign and save the
  colour when a region is added, including a UniProt batch; editing or renaming must not
  pick a new one. Skip colours already in use before repeating the palette. Reimporting
  keeps existing colours, and old annotations without a saved colour keep their original
  name-based fallback (`regionColor`), so opening a file never recolours it.
- **Protein display**: the inspector's diagram and the outline show all regions; the map's
  Regions toggle hides or shows them without changing its top-level/all detail choice.
  Visibility and detail are remembered separately. Nested
  or overlapping regions occupy separate lanes. Region actions act on the region, not the
  whole CDS. A selected region has its own inspector header and a path back to its
  enclosing region and CDS. View in sequence and View on map carry its own range across.
  The inspector's list opens by default if diagram labels clip, with collapsible groups
  that reopen when a descendant is selected. The editor is in `src/views/proteinRegionDialog.ts`.
  Both map modes draw a region as a stripe in its colour along its CDS's outer edge (the
  linear map's bar's bottom edge), inside the band and cut to its shape, so the CDS keeps
  its colour and its name in the rest of the band. Filling the arrow with segments was
  tried and hid both; a tint where no region was made the CDS seem to change colour as
  regions were shown or hidden; brackets just outside the CDS sat where cut sites' ticks
  and primers are drawn, and on a busy map were covered by them. The first lane is a
  4 px stripe at the edge and each further lane (nesting, overlaps) a 2 px one inside it;
  the name stays inside while it fits what is left (`fitsAcross`), so with nesting it can
  move outside at a large label size, and under its bar on the linear map. A stripe is a
  group of the stripe drawn and a wider clear stroke the pointer finds. Region names are
  plain grey at regular weight after a square of the region's colour: beside the circular
  map or below the linear map's lane on a light solid leader from the stripe. On the
  linear map, region labels share rows with short feature names so both can use the
  space under nearby features. Hovering a stripe or name highlights its leader and
  every piece of that region and outlines its owning CDS, including for a
  nested region. This is local map state, cleared on redraw or hiding the view, never a
  store selection. Selection styling wins, and label weight stays fixed in every state
  to match its measured width. Map tooltips name the owning CDS as well as region details.
  The detail choice follows enzymes in the map controls and only appears when regions
  are visible and a valid parent link makes top-level/all show different annotations.
  Independent overlaps alone do not need that choice. In the outline, all feature rows
  share a disclosure gutter while any listed feature has regions, so names stay aligned.
  Sequence and the Primers tab's local sequence panel share a Regions toggle: solid bars
  and captions sit below their CDS, in separate tracks for overlaps, whether or not
  translation is shown. They use `src/views/regionTracks.ts` to pack and draw both the
  bars and captions, so names do not collide or widen the scroller. The primer's panel
  shows all regions in its visible template window, including neighbouring boundaries.
  The Reads tab's alignment has its own display-only Regions toggle (off by default,
  hidden when no CDS has drawable regions), mapping CDS regions onto alignment columns
  through `src/lib/alignRegions.ts` right below the Features strip.
- **The protein figure** (in Protein details, `src/views/proteinDialog.ts`) opens from
  Details & schematic… in the inspector for a CDS or one of its regions. It is laid out
  once as shapes with concrete colours (`src/lib/proteinFigure.ts`), which `src/views/proteinFigure.ts` draws
  as SVG in the dialog, paints on a canvas for the PNG and writes as the SVG file, so all
  three match. Painting from the shapes, not loading the SVG as an image, keeps `data:`
  and `blob:` images out of the Content Security Policy, and lets Copy image make the PNG
  within the click, which Safari's clipboard requires. The Transparent background checkbox
  applies to both formats and Copy image, with white as the default. Regions with drawn
  parts are brackets under them; the rest are blocks, the longest on the protein's line and one
  inside another in a lane under it. A name goes straight over its block where it can
  without hiding a neighbour's leader, else on an elbow leader, a crowd of them rising to
  a peak (left half pointing left) so no leader crosses a name; a randomised test holds
  that no name overlaps a name, a block or a line. The PNG is three times the figure's
  size and says so (`pngWithDpi`), so a slide places it at the size it was drawn. The
  shell writes its bytes with `write_bytes`, which takes them as the request's body
  rather than JSON, with the path in a header.
- **Protein details** keeps the sequence in sight: the list of regions under the figure
  starts folded (the figure shows and picks them all). Picking the selected region again
  selects its whole CDS. Edit region… there gives the dialog's place to the region editor,
  which brings Protein details back when it closes,
  saved or not (`onClose` of `openProteinRegionDialog`); opened from the inspector, the
  editor closes to the window. Stacking the editor over it was the alternative, but it
  would darken the window twice and leave numbers from before the edit showing beneath.
- **Dragging a region's ends** (`src/lib/regionEdges.ts`): in the Sequence tab a selected
  region has a handle at each end, as a selected primer has in the Primers tab, and a drag
  or the arrow keys move that end a codon at a time, as regions are numbered in residues.
  Only a CDS has regions, so nothing here moves a base at a time; a part of a feature that
  is DNA, like a promoter's −10 box, is a feature of its own. A handle moves an edge
  between residues: its region's end, and a region on the same level (the same parent, or
  none) that meets it there, so regions that met (FR1 and CDR1) still meet; with ⌥ (Alt)
  held, even partway through a drag, its region's end moves alone, which parts them. Only
  the tooltip of a handle that moves two regions says so, as elsewhere ⌥ changes nothing,
  and nothing else needs to: a region that meets it snaps back as ⌥ is pressed. Some Linux
  desktops take Alt-drag for moving the window, but Alt with the arrow keys still works
  there. A parent or child ending there too stays put and only limits the move: moving it
  along once coupled a child pulled up to its parent's end to it for good. A child can't
  leave its parent, a parent can't leave out a child, and every region keeps a residue.
  Nor do two regions on one level that overlap and end together move together. An end that
  didn't move keeps its exact bases. An imported region's entry numbers move by as much as
  it does, and it counts as edited, so the next import of its entry keeps it. The moves of
  a drag are one undo step.
- **Regions from a selection** use `selectedProteinResidues` for both the inspector and
  right-click menu: coordinates follow the CDS's direction and splicing, partial codons
  expand to whole residues, and a terminal stop is excluded. When several CDSs contain
  the selection, ask which protein owns the region rather than silently choosing one.
  Right-clicking a drawn feature within a plain selection keeps that selection.
- **Selected amino acids** (`src/lib/codonSelection.ts`): `selectedAminoAcidCount` and
  `selectedCodonProtein` share one pick-resolution and translation helper so the status
  bar and Selection inspector always agree across `/codon_start`, spliced exons, circular
  origin crossings, U-as-T and amber suppression. The Selection inspector shows the
  amino-acid count for any valid codon picks, and its foldable `Protein` section (mass,
  ε280, A280 and Copy protein) only when every valid pick belongs to one CDS and forms a
  single contiguous residue span — including across an intron or the origin where the
  underlying DNA selection holds multiple ranges.
- **Features into regions** (`src/lib/foldRegions.ts`): files often mark a protein's
  domains, CDRs, linkers and tags as short features inside its CDS, and each can become a
  region of it, the feature deleted, in one `store.apply`. A feature is listed when every
  base is a coding base of the CDS (none in an intron, before `/codon_start`, past its
  ends or only in its stop) and its type is part of a protein: `misc_feature`, `variation`
  and other software's `region`, unless the name is DNA (MCS, lox, att, an operator…);
  GenBank's peptide types; other software's `domain`, `tag`, `linker`, `epitope` and
  `motif`; or a CDS read the same way in the same frame (a fused protein, or a framework
  annotated as a CDS, as `testdata/library/library-parent.gb` does). Residues take whole
  codons, as selections do. A row on the other strand, or already a region (same name and
  residues: an Export copy keeps its regions on the CDS too), starts unticked; a feature
  without a direction (Benchling's "none" too) is on either. Residues in pieces can't be
  one region, so that row can't be ticked. The kind comes from what `regionFeatureNotes`
  wrote (`parseRegionFeatureNote`), else the type, else the name (`kindFromName`), never a
  GenBank type. The feature's own colour carries over unless the app doesn't draw it or it
  is the CDS's, where the stripe wouldn't show; its other notes become the region's note
  and its library design the region's; other qualifiers are named as lost. A new region
  goes under the smallest larger region, new or old, that holds it, and regions there
  before are left as they were; a folded CDS's own regions come along under its region.
  The dialog (`src/views/foldRegionsDialog.ts`) opens from a link in the inspector's
  Protein regions section and the CDS's right-click menu, both shown only while a row
  would start ticked, so a CDS with only DNA or regions inside never nags; or from a
  feature's right-click (`foldTargets`), with only that feature ticked, asking which CDS
  when several hold it. Select all includes every tickable row, even those that start
  unticked; it never selects a feature in separate pieces. Its swatches show the colours
  applying gives (`foldColors`).
- **Library designs on regions** are optional and separate from their kind: a CDR or a
  variable domain does not automatically vary between clones. `variableProteinFeatures`
  projects only marked regions into the existing read-analysis model, as noncoding
  features inside the real CDS, so its frame and translation are counted once. It never
  adds document features. Ordinary feature-based library designs continue to work.
- **Portable export**: normal Save keeps regions attached. The Export dialog can include
  them as ordinary annotations in a GenBank copy (`proteinRegionFeatures`); this leaves
  the open document alone, and the copy keeps the regions on its CDS too. Importing that
  copy also imports those ordinary annotations. Their first /note says what the region
  is, `<kind>[, predicted]; <CDS>, residues a-b[; UniProtKB <entry> s-e]`, and the
  region's note follows, a value per line (`regionFeatureNotes`); Add as feature writes
  the same without the CDS and residues.
- **UniProt** (`src/lib/uniprot.ts`) is one of the two things the page fetches from the
  internet, and only when asked to (`fetchUniprotEntry` in `src/platform.ts`, the page's
  own `fetch`; the API allows any origin); the other is a feedback report the user sends
  (`docs/agents/updates-and-reports.md`). `connect-src` in the Content Security Policy names both, so the page can reach
  nothing else. The update check is the shell's, not the page's. Only accessions are sent;
  the construct is compared here. A lookup is the user's: typing accessions, or opening Get
  from UniProt… for a CDS, which looks up the entries it used before. The fields asked for
  are the kinds `parseEntry` reads (`KINDS`), so a kind added there goes in
  `UNIPROT_FIELDS` too. A construct's protein is rarely the entry's (both mRNAs Q9UKG4
  cites differ from it, one in length), so residues are never taken at face value: the
  CDS's translation is aligned locally with gaps, and regions are carried across. Under
  `MIN_IDENTITY` nothing is placed, since a wrong accession would otherwise mark the wrong
  bases. Domains, repeats, motifs and other bounded regions are offered too. Locally edited
  imported regions keep their source key and survive another import of that entry.
- **Each region's evidence** comes from the alignment that placed it: traceback keeps its
  columns (`path`), so a region's identity (identical over aligned pairs) and coverage
  (entry residues paired, gaps inside counted, out of the whole region) are counted
  (`regionMatch`), and View alignment shows those columns, each protein numbered its own
  way (`regionColumns`). Whole means every residue paired with nothing between; gapped,
  both ends paired but not all between; clipped, an end unpaired, and the row then names
  the entry's residues that did line up and where. Only whole regions at
  `STRONG_IDENTITY` or more start ticked; anything else waits for the user to tick it.
- **Several entries** (`src/lib/uniprotImport.ts`, `src/views/uniprotDialog.ts`): a
  chimera's domains come from more than one protein, so the dialog keeps every entry looked
  up, each with its rows, ticks and an optional limit to residues of the CDS, which the
  user sets where they know a junction; numbers stay the whole CDS's, and a region the
  limit may cut says so. A failed lookup is one entry's state, never the dialog's, and
  never silent: the entry stays listed, named as typed, with why (`LookupFailure`: not
  found, a network error, or something else), and Try again where that may help. A piece
  typed with a digit but no accession in it is listed the same way and never sent
  (`lookupsIn`), as a made-up ID once vanished without a word; several typed at once open
  All, where every entry's state shows. `window.__strandivoUniprot` stands in for the
  request alone: it gives the entry's JSON or a `Response`, read as UniProt's would be, and
  a throw is the network failing. All lists every entry's rows by CDS position. Rows of the same kind from different entries
  that share at least half the longer stretch are rivals, and say so; where both are well
  supported, or the CDS already has a region of that kind there (another entry's, or the
  user's), neither starts ticked, as which homologue a stretch came from is the user's to
  say. A region inside a much larger one of its kind is another annotation, not a rival.
  New rows of an entry the CDS already used start unticked too, since what was left out
  was left out on purpose. An import only adds and moves: a row already on the CDS shows
  as there, an edited one is kept, and a region placed elsewhere now moves only when
  ticked, keeping its id and colour; the user's regions and other entries' are never
  touched. A region is found again by its entry and key, or by its entry, kind and name
  over the same residues of the entry, so UniProt renumbering adds nothing twice. Everything
  ticked is one `store.apply`.
- **Which entries a CDS used** is read from what it keeps, with no field of its own
  (`rememberedEntries`): its UniProt `/db_xref`s, as ENA's records have them
  (`UniProtKB/Swiss-Prot:…`), then its regions' accessions. The cross-reference says which
  protein the CDS is, so an import adds one only when one entry was looked up, the CDS had
  none and every imported region on it is that entry's (`importNotes`). An entry giving
  part of a chimera is named by its regions alone, and cross-references already there stay.
