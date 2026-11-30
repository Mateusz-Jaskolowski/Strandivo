// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// The Settings window: a tab for each kind of setting (src/lib/settingsTabs.ts), opened at
// the tab last shown unless another window asks for one.

import { h } from "./ui/dom.ts";
import { DEFAULT_LAB_FIELDS, DEFAULT_SETTINGS, loadSettings, onSettingsChanged, saveSettings, type Settings } from "./settings.ts";
import { DEFAULT_SIDEBAR_ORDER, moveSection, SIDEBAR_SECTIONS } from "./lib/sidebar.ts";
import { iconSvg } from "./ui/icons.ts";
import { browserAsksNotToTrack, isDesktop, onSettingsTab, openUsagePage, setWindowTitle } from "./platform.ts";
import { DEFAULT_CONDITIONS, TM_METHODS, usesConditions, type TmConditions, type TmMethod } from "./lib/primers.ts";
import { annealingRuleText, NEB_POLYMERASES, nebPolymerase } from "./lib/polymerases.ts";
import { THEME_LABELS, THEMES, type Appearance } from "./lib/themes.ts";
import { isSettingsTab, SETTINGS_TABS, tabAfterKey, tabLabel, type SettingsTab } from "./lib/settingsTabs.ts";

/** The tab last shown, for the whole app: Settings opens at it again. */
const TAB_KEY = "strandivo.settingsTab";

function rememberedTab(): SettingsTab {
  try {
    const tab = localStorage.getItem(TAB_KEY);
    return isSettingsTab(tab) ? tab : "general";
  } catch {
    return "general";
  }
}

const TRIM_LEVELS: [string, number][] = [
  ["Off", 0],
  ["Lenient", 0.1],
  ["Standard", 0.05],
  ["Strict", 0.01]
];

const TM_CONDITIONS: [keyof TmConditions, string, string, number][] = [
  ["monovalent", "Na⁺ / K⁺", "mM", 1000],
  ["divalent", "Mg²⁺", "mM", 100],
  ["dntp", "dNTPs (total)", "mM", 100],
  ["primer", "Each primer", "nM", 100000]
];

const LABEL_SIZES: [string, number][] = [
  ["Small", 5],
  ["Medium", 8],
  ["Large", 11],
  ["Extra large", 14]
];

/**
 * `embedded`: shown inside the main window (in a browser) rather than as its own window.
 * `tab`: the tab to open at, else the one last shown.
 */
export function mountSettings(root: HTMLElement, embedded = false, tab?: SettingsTab) {
  if (!embedded) {
    document.body.classList.add("ps-settings-body");
    void setWindowTitle("Settings");
  }
  let s: Settings = loadSettings();
  const commit = (next: Settings) => {
    s = next;
    void saveSettings(s);
    saved.classList.add("ps-visible");
    clearTimeout(savedTimer);
    savedTimer = window.setTimeout(() => saved.classList.remove("ps-visible"), 1200);
  };
  let savedTimer: number | undefined;
  const saved = h("span", { class: "ps-saved" }, "Saved");

  const row = (label: string, hint: string | null, control: Node) =>
    h("div", { class: "ps-set-row" }, h("div", { class: "ps-set-label" }, h("div", null, label), hint && h("div", { class: "ps-set-hint" }, hint)), h("div", { class: "ps-set-control" }, control));

  const segmented = <T>(options: [string, T][], value: T, onPick: (v: T) => void) => {
    const wrap = h("div", { class: "ps-seg" });
    const draw = (current: T) => {
      wrap.replaceChildren(
        ...options.map(([label, v]) =>
          h(
            "button",
            {
              class: `ps-seg-btn${v === current ? " ps-seg-on" : ""}`,
              onclick: () => {
                onPick(v);
                draw(v);
              }
            },
            label
          )
        )
      );
    };
    draw(value);
    return wrap;
  };

  const check = (label: string, value: boolean, onChange: (v: boolean) => void, disabled = false) =>
    h(
      "label",
      { class: "ps-check" },
      h("input", { type: "checkbox", checked: value, disabled, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) }),
      label
    );

  const nearestLabel = LABEL_SIZES.reduce((best, cur) => (Math.abs(cur[1] - s.labelSize) < Math.abs(best[1] - s.labelSize) ? cur : best))[1];
  const fieldsBox = h("textarea", {
    class: "ps-set-textarea",
    rows: "11",
    spellcheck: "false",
    onchange: (e: Event) => {
      const names = (e.target as HTMLTextAreaElement).value
        .split("\n")
        .map(x => x.trim())
        .filter(Boolean);
      commit({ ...s, labFields: names.length ? Array.from(new Set(names)) : DEFAULT_LAB_FIELDS });
    }
  }) as HTMLTextAreaElement;
  fieldsBox.value = s.labFields.join("\n");

  // Tm: the method, and the reaction conditions the nearest-neighbour methods use.
  const tmAbout = h("div", { class: "ps-set-hint" });
  const tmMethod = h(
    "select",
    {
      class: "ps-set-select",
      "aria-label": "Tm method",
      onchange: (e: Event) => {
        commit({ ...s, tm: { ...s.tm, method: (e.target as HTMLSelectElement).value as TmMethod } });
        drawTm();
      }
    },
    TM_METHODS.map(m => h("option", { value: m.id, selected: m.id === s.tm.method }, m.label))
  ) as HTMLSelectElement;
  const tmInputs = TM_CONDITIONS.map(([key, label, unit, max]) => {
    const input = h("input", {
      type: "number",
      class: "ps-set-number",
      min: "0",
      max: String(max),
      step: "any",
      "aria-label": label,
      onchange: (e: Event) => {
        const v = Number((e.target as HTMLInputElement).value);
        if (Number.isFinite(v) && v >= 0) commit({ ...s, tm: { ...s.tm, [key]: Math.min(max, v) } });
        drawTm();
      }
    }) as HTMLInputElement;
    return { key, input, el: h("label", { class: "ps-tm-field" }, h("span", null, label), input, h("span", { class: "ps-muted" }, unit)) };
  });
  // The NEB method's polymerase, which brings its buffer's salt and its own primer
  // concentration; picking one starts the concentration at the polymerase's.
  const nebAbout = h("div", { class: "ps-set-hint" });
  const families = [...new Set(NEB_POLYMERASES.map(p => p.family))];
  const nebSelect = h(
    "select",
    {
      class: "ps-set-select",
      "aria-label": "NEB polymerase",
      onchange: (e: Event) => {
        const p = nebPolymerase((e.target as HTMLSelectElement).value);
        commit({ ...s, tm: { ...s.tm, polymerase: p.id, nebPrimer: p.primer } });
        drawTm();
      }
    },
    families.map(f => h("optgroup", { label: f }, NEB_POLYMERASES.filter(p => p.family === f).map(p => h("option", { value: p.id }, p.name))))
  ) as HTMLSelectElement;
  const nebPrimer = h("input", {
    type: "number",
    class: "ps-set-number",
    min: "1",
    max: "100000",
    step: "any",
    "aria-label": "Each primer, for the NEB polymerase",
    onchange: (e: Event) => {
      const v = Number((e.target as HTMLInputElement).value);
      if (Number.isFinite(v) && v > 0) commit({ ...s, tm: { ...s.tm, nebPrimer: Math.min(100000, v) } });
      drawTm();
    }
  }) as HTMLInputElement;
  const nebRow = row(
    "NEB polymerase",
    "Sets the buffer's salt, and the annealing temperature PCR products show.",
    h("div", { class: "ps-set-stack" }, nebSelect, nebAbout, h("label", { class: "ps-tm-field" }, h("span", null, "Each primer"), nebPrimer, h("span", { class: "ps-muted" }, "nM")))
  );
  const drawTm = () => {
    tmMethod.value = s.tm.method;
    tmAbout.textContent = TM_METHODS.find(m => m.id === s.tm.method)?.about ?? "";
    for (const f of tmInputs) {
      f.input.value = String(s.tm[f.key]);
      f.input.disabled = !usesConditions(s.tm.method);
    }
    const p = nebPolymerase(s.tm.polymerase);
    nebSelect.value = p.id;
    nebPrimer.value = String(s.tm.nebPrimer);
    nebAbout.textContent = `${p.also ? `Also ${p.also}. ` : ""}Annealing temperature: ${annealingRuleText(p.annealing)}.`;
    nebRow.hidden = s.tm.method !== "neb";
  };
  drawTm();

  // The sidebar's order, which dragging a heading in a file's sidebar changes too.
  const sidebarList = h("ol", { class: "ps-order", "aria-label": "Sidebar sections in order" });
  const drawSidebar = () => {
    const order = s.sidebar.order;
    const label = (id: string) => SIDEBAR_SECTIONS.find(x => x.id === id)?.label ?? id;
    const step = (id: (typeof order)[number], by: -1 | 1, i: number) =>
      h(
        "button",
        {
          type: "button",
          class: "ps-order-btn",
          "aria-label": `Move ${label(id).toLowerCase()} ${by < 0 ? "up" : "down"}`,
          disabled: by < 0 ? i === 0 : i === order.length - 1,
          onclick: () => {
            commit({ ...s, sidebar: { ...s.sidebar, order: moveSection(order, id, by < 0 ? i - 1 : i + 2) } });
            drawSidebar();
          }
        },
        iconSvg("chevronDown", 14)
      );
    sidebarList.replaceChildren(...order.map((id, i) => h("li", { class: "ps-order-row" }, h("span", { class: "ps-order-name" }, label(id)), step(id, -1, i), step(id, 1, i))));
  };
  drawSidebar();
  const offChanges = onSettingsChanged(next => {
    if (!sidebarList.isConnected) return void offChanges();
    s = next;
    drawSidebar();
  });

  /** Each tab's rows, in the order shown. */
  const panels: Record<SettingsTab, (Node | string)[]> = {
    general: [
      row(
        "Appearance",
        "System follows your computer's light or dark mode.",
        segmented<Appearance>(
          [["System", "system"], ...THEMES.map((t): [string, Appearance] => [THEME_LABELS[t], t])],
          s.appearance,
          v => commit({ ...s, appearance: v })
        )
      ),
      row(
        "Show when opening a file",
        "Default visibility for newly opened files.",
        h(
          "div",
          { class: "ps-check-grid" },
          check("Features", s.show.features, v => commit({ ...s, show: { ...s.show, features: v } })),
          check("Primers", s.show.primers, v => commit({ ...s, show: { ...s.show, primers: v } })),
          check("Restriction sites", s.show.cutsites, v => commit({ ...s, show: { ...s.show, cutsites: v } })),
          check("Map ruler", s.show.ruler, v => commit({ ...s, show: { ...s.show, ruler: v } })),
          check("CDS translations", s.show.cdsFeatureTranslations, v => commit({ ...s, show: { ...s.show, cdsFeatureTranslations: v } })),
          check("ORFs", s.show.orfs, v => commit({ ...s, show: { ...s.show, orfs: v } }))
        )
      ),
      row(
        "Sidebar",
        "Order of sections in the left sidebar.",
        h(
          "div",
          { class: "ps-set-stack" },
          sidebarList,
          h(
            "button",
            {
              class: "ps-btn ps-btn-quiet",
              onclick: () => {
                commit({ ...s, sidebar: { order: DEFAULT_SIDEBAR_ORDER, folded: [] } });
                drawSidebar();
              }
            },
            "Reset order"
          )
        )
      ),
      row(
        "Feature detection",
        "Offer to scan for common plasmid parts when opening a file with few features.",
        check("Offer when a file looks unannotated", s.offerDetection !== false, v => commit({ ...s, offerDetection: v }))
      )
    ],
    maps: [
      row(
        "Label size",
        "Font size of labels on the circular map.",
        segmented(LABEL_SIZES, nearestLabel, v => commit({ ...s, labelSize: v }))
      ),
      row(
        "Sequence letters",
        null,
        segmented<Settings["sequenceCase"]>(
          [
            ["As in file", "noPreference"],
            ["UPPER", "uppercase"],
            ["lower", "lowercase"]
          ],
          s.sequenceCase,
          v => commit({ ...s, sequenceCase: v })
        )
      ),
      row(
        "Open reading frames",
        "From a start codon to the next stop, on both strands. Shorter ORFs inside a longer one in the same frame are not shown.",
        h(
          "div",
          { class: "ps-set-stack" },
          h(
            "label",
            { class: "ps-tm-field" },
            h("span", null, "Shortest"),
            h("input", {
              type: "number",
              class: "ps-set-number",
              min: "10",
              max: "1000",
              step: "1",
              value: String(s.orfs.minCodons),
              "aria-label": "Shortest ORF in amino acids",
              onchange: (e: Event) => {
                const input = e.target as HTMLInputElement;
                const v = Math.round(Number(input.value));
                if (Number.isFinite(v) && v >= 10) commit({ ...s, orfs: { ...s.orfs, minCodons: Math.min(1000, v) } });
                input.value = String(s.orfs.minCodons);
              }
            }),
            h("span", { class: "ps-muted" }, "amino acids")
          ),
          check("Also start at GTG and TTG", s.orfs.alternativeStarts, v => commit({ ...s, orfs: { ...s.orfs, alternativeStarts: v } }))
        )
      ),
      row(
        "Amber stop codon",
        "For amber suppressor strains such as TG1 and XL1-Blue (phage display). Applies to translations, ORFs and read differences.",
        check("Read TAG as Q", s.amberAsQ, v => commit({ ...s, amberAsQ: v }))
      )
    ],
    primers: [
      row("Tm method", "Used for all primer Tm calculations and primer design.", h("div", { class: "ps-set-stack" }, tmMethod, tmAbout)),
      nebRow,
      row(
        "Reaction conditions",
        "Used by the SantaLucia and Breslauer methods. Defaults match primer3.",
        h(
          "div",
          { class: "ps-set-stack" },
          h("div", { class: "ps-tm-grid" }, tmInputs.map(f => f.el)),
          h(
            "button",
            {
              class: "ps-btn ps-btn-quiet",
              onclick: () => {
                commit({ ...s, tm: { ...s.tm, ...DEFAULT_CONDITIONS } });
                drawTm();
              }
            },
            "Reset to defaults"
          )
        )
      )
    ],
    sequencing: [
      row(
        "Minimum quality",
        "Differences supported by bases below this Phred score are marked uncertain (Q20 = 1 error in 100).",
        h("input", {
          type: "number",
          class: "ps-set-number",
          min: "0",
          max: "60",
          value: String(s.minQuality),
          onchange: (e: Event) => {
            const v = Math.round(Number((e.target as HTMLInputElement).value));
            if (Number.isFinite(v)) commit({ ...s, minQuality: Math.max(0, Math.min(60, v)) });
          }
        })
      ),
      row(
        "Quality trimming",
        "How much of the noisy start and end of each read is ignored.",
        segmented(TRIM_LEVELS, TRIM_LEVELS.find(t => t[1] === s.trimCutoff)?.[1] ?? 0.05, v => commit({ ...s, trimCutoff: v }))
      )
    ],
    plasmid: [
      row("Lab fields", "Shown on every plasmid's Info tab, one per line. Values are saved inside each file.", fieldsBox),
      h(
        "div",
        { class: "ps-set-actions" },
        h(
          "button",
          {
            class: "ps-btn ps-btn-quiet",
            onclick: () => {
              fieldsBox.value = DEFAULT_LAB_FIELDS.join("\n");
              commit({ ...s, labFields: DEFAULT_LAB_FIELDS });
            }
          },
          "Restore default fields"
        )
      )
    ],
    updates: [
      // A browser has nothing to install: a reload is the latest release.
      isDesktop
        ? row(
            "Updates",
            "Checks updates.strandivo.com once a day and installs updates only when you choose.",
            check("Check for updates automatically", s.checkForUpdates !== false, v => commit({ ...s, checkForUpdates: v }))
          )
        : "",
      // For automatic checks and Check for Updates… alike (src/updates.ts).
      isDesktop
        ? row(
            "Preview updates",
            "Release candidates to try before each release. Turning this off keeps your version until the next release.",
            check("Include preview updates", s.previewUpdates === true, v => commit({ ...s, previewUpdates: v }))
          )
        : "",
      row(
        "Usage statistics",
        isDesktop
          ? "Which features are used and on which operating systems — never your files, sequences, names or anything that identifies you."
          : browserAsksNotToTrack()
            ? "Off, as your browser asks sites not to track you."
            : "Which features are used and in which browsers — never your files, file names, sequences or anything that identifies you. On unless you turn it off.",
        h(
          "div",
          null,
          check("Share anonymous usage statistics", s.shareUsage === true && !browserAsksNotToTrack(), v => commit({ ...s, shareUsage: v }), browserAsksNotToTrack()),
          h("button", { type: "button", class: "sv-btn sv-btn-small", onclick: () => void openUsagePage() }, "What is sent")
        )
      )
    ]
  };

  // The tab bar, as WAI-ARIA's tabs pattern has it: one tab in the Tab order, the arrow
  // keys, Home and End to move along, and each panel named by its tab.
  let current: SettingsTab = tab ?? (embedded ? null : tabFromAddress()) ?? rememberedTab();
  const tabButtons = new Map<SettingsTab, HTMLButtonElement>();
  const panelEls = new Map<SettingsTab, HTMLElement>();
  for (const { id } of SETTINGS_TABS) {
    tabButtons.set(
      id,
      h(
        "button",
        {
          type: "button",
          role: "tab",
          id: `ps-tab-${id}`,
          class: "ps-tab",
          "aria-controls": `ps-panel-${id}`,
          onclick: () => show(id),
          onkeydown: (e: KeyboardEvent) => {
            const to = tabAfterKey(id, e.key);
            if (!to) return;
            e.preventDefault();
            show(to);
            tabButtons.get(to)?.focus();
          }
        },
        tabLabel(id, isDesktop)
      ) as HTMLButtonElement
    );
    panelEls.set(id, h("section", { class: "ps-set-section ps-tab-panel", role: "tabpanel", id: `ps-panel-${id}`, "aria-labelledby": `ps-tab-${id}` }, ...panels[id]));
  }
  const tablist = h("div", { class: "ps-tabs", role: "tablist", "aria-label": "Settings" }, [...tabButtons.values()]);

  function show(next: SettingsTab) {
    current = next;
    for (const [id, button] of tabButtons) {
      const on = id === next;
      button.setAttribute("aria-selected", String(on));
      button.tabIndex = on ? 0 : -1;
      panelEls.get(id)!.hidden = !on;
    }
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      /* storage unavailable: Settings opens at General next time */
    }
  }

  root.appendChild(
    h(
      "div",
      { class: "ps-settings" },
      h("header", { class: "ps-settings-head" }, h("h1", null, "Settings"), saved),
      // Browsers can clear what a site keeps, and the app has its own.
      isDesktop ? "" : h("p", { class: "sv-small sv-dim ps-settings-note" }, "These settings are saved in this browser, separate from the desktop app."),
      tablist,
      ...panelEls.values(),
      h(
        "footer",
        { class: "ps-settings-foot" },
        h(
          "button",
          {
            class: "ps-btn ps-btn-quiet",
            onclick: () => {
              // Resetting isn't a first launch: the welcome window stays seen, and statistics
              // never turn on (in a browser, where they are on by default, they stay as chosen).
              commit({ ...DEFAULT_SETTINGS, welcomeSeen: s.welcomeSeen, shareUsage: s.shareUsage && DEFAULT_SETTINGS.shareUsage });
              root.replaceChildren();
              mountSettings(root, embedded, current);
            }
          },
          "Reset all settings"
        )
      )
    )
  );
  show(current);
  // Another window asked for a tab (the Info tab's amber link): the mount showing now
  // shows it. The window listens once, as a reset mounts Settings again.
  if (!embedded) {
    showAskedTab = show;
    if (!listening) {
      listening = true;
      onSettingsTab(next => showAskedTab?.(next)).catch(() => (listening = false));
    }
  }
}

/**
 * How the Settings window's current mount shows a tab another window asks for. One listener
 * serves every mount: with one per mount, a reset's old listener could take the request,
 * which the shell hands out once, and drop it.
 */
let showAskedTab: ((tab: SettingsTab) => void) | undefined;
let listening = false;

/** The tab a browser's Settings window was opened at (`?settings&tab=…`), if any. */
function tabFromAddress(): SettingsTab | null {
  const tab = new URLSearchParams(location.search).get("tab");
  return isSettingsTab(tab) ? tab : null;
}
