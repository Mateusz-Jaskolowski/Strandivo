// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

//! Desktop shell: one main window with a tab per document, native menus, file
//! associations, the construct library's folder listing, the Sanger alignment commands,
//! feature detection, updates (`updates.rs`) and what a crash leaves (`crash.rs`).

mod app_data;
mod appearance;
mod crash;
mod feedback;
mod library_files;
mod pdf;
mod usage;
mod updates;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{AboutMetadata, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

const APP_NAME: &str = "Strandivo";
const MAIN_LABEL: &str = "main";
const SETTINGS_LABEL: &str = "settings";
const LIBRARY_LABEL: &str = "library";
const ENZYMES_LABEL: &str = "enzymes";

/// The Settings window's tabs (`SETTINGS_TABS` in src/lib/settingsTabs.ts, whose test holds
/// this list to it), so only a tab it has is passed on.
const SETTINGS_TABS: &[&str] = &["general", "maps", "primers", "sequencing", "plasmid", "updates"];

/// Extensions offered in the Open dialog.
const OPEN_EXTENSIONS: &[&str] = &[
    "dna", "gb", "gbk", "gbff", "genbank", "ape", "fa", "fasta", "fas", "fna", "ffn", "faa", "json", "xml", "rdf",
    "sbol", "gff", "gff3", "geneious", "prot", "gp", "genpep", "ab1", "abi", "fastq", "fq", "svcheck",
];

/// Files the construct library lists: constructs, not reads or generic data files.
const LIBRARY_EXTENSIONS: &[&str] = &["dna", "gb", "gbk", "gbff", "genbank", "ape", "fa", "fasta", "fas", "fna", "ffn"];

/// At most this many files are listed from one library folder, at most this deep.
const MAX_LISTED: usize = 5000;
const MAX_DEPTH: usize = 8;

#[derive(Default)]
struct AppState {
    /// Files to open (`None` = a new sequence) while the main window's page isn't listening yet.
    pending: Vec<Option<PathBuf>>,
    /// The main window's page asked for its files, so it now hears "open-files" events.
    main_ready: bool,
    enzyme_section: Option<String>,
    /// The tab Settings was asked to open at, until its window takes it.
    settings_tab: Option<String>,
    quitting: bool,
    /// The last menu command a key ran, and whether the page or the menu ran it
    /// (`shortcut_ran_twice`).
    last_shortcut: Option<(String, ShortcutFrom, Instant)>,
}

#[derive(Clone, Copy, PartialEq)]
enum ShortcutFrom {
    Page,
    Menu,
}

type Shared = Mutex<AppState>;

/// Absolute, symlink-resolved path, without the `\\?\` prefix Windows adds when
/// canonicalizing (file dialogs and other apps don't understand it).
fn normalize_path(p: PathBuf) -> PathBuf {
    let canonical = p.canonicalize().unwrap_or(p);
    #[cfg(windows)]
    {
        let s = canonical.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(rest.to_string());
            }
        }
    }
    canonical
}

/// Opens files (`None` = a new sequence) as tabs in the main window.
fn open_targets<R: Runtime>(app: &AppHandle<R>, targets: Vec<Option<PathBuf>>) {
    let targets: Vec<Option<PathBuf>> = targets.into_iter().map(|t| t.map(normalize_path)).collect();
    let ready = {
        let state = app.state::<Shared>();
        let mut st = state.lock().unwrap();
        if !st.main_ready {
            st.pending.extend(targets.iter().cloned());
        }
        st.main_ready
    };
    if ready {
        let payload: Vec<Option<String>> = targets
            .iter()
            .map(|t| t.as_ref().map(|p| p.to_string_lossy().into_owned()))
            .collect();
        let _ = app.emit_to(MAIN_LABEL, "open-files", payload);
    }
    show_main_window(app);
}

fn open_paths<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    if !paths.is_empty() {
        open_targets(app, paths.into_iter().map(Some).collect());
    }
}

/// A window showing the app's page, its title bar (and on Windows its menu bar) and
/// background in the look the page's theme last asked for (appearance.rs).
fn app_window<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    label: &str,
    title: &str,
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    appearance::style(WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into())).title(title))
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(MAIN_LABEL) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    #[allow(unused_mut)]
    let mut builder = app_window(app, MAIN_LABEL, APP_NAME)
        .inner_size(1360.0, 880.0)
        .min_inner_size(820.0, 560.0)
        .center();
    #[cfg(target_os = "macos")]
    {
        // The window buttons sit in the app bar at the top, which is also the drag area.
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
    }
    if let Err(e) = builder.build() {
        eprintln!("could not open the main window: {e}");
    }
}

fn show_settings_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(SETTINGS_LABEL) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = app_window(app, SETTINGS_LABEL, "Settings")
        .inner_size(700.0, 780.0)
        .min_inner_size(560.0, 480.0)
        .center()
        .build();
}

/// The lab's primer library: one window for the whole app, like Settings.
fn show_library_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(LIBRARY_LABEL) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = app_window(app, LIBRARY_LABEL, "Primer Library")
        .inner_size(900.0, 640.0)
        .min_inner_size(600.0, 400.0)
        .center()
        .build();
}

fn show_enzyme_library_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(ENZYMES_LABEL) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = app_window(app, ENZYMES_LABEL, "Enzyme Library")
        .inner_size(940.0, 640.0)
        .min_inner_size(640.0, 440.0)
        .center()
        .build();
}

fn prompt_open<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    app.dialog()
        .file()
        .set_title("Open")
        .add_filter("Sequences and traces", OPEN_EXTENSIONS)
        .pick_files(move |picked| {
            let Some(picked) = picked else { return };
            let paths: Vec<PathBuf> = picked.into_iter().filter_map(|p| p.into_path().ok()).collect();
            open_paths(&handle, paths);
        });
}

/// ⌘W: closes the current tab in the main window, and Settings or a library window
/// themselves.
fn close_focused<R: Runtime>(app: &AppHandle<R>) {
    for (label, w) in app.webview_windows() {
        if w.is_focused().unwrap_or(false) {
            if label == MAIN_LABEL {
                let _ = app.emit_to(MAIN_LABEL, "menu", "close".to_string());
            } else {
                let _ = w.close();
            }
            return;
        }
    }
}

/// What a menu item does, whether it was chosen or its key was pressed.
fn menu_action<R: Runtime>(app: &AppHandle<R>, id: &str) {
    match id {
        "new" => open_targets(app, vec![None]),
        "open" => prompt_open(app),
        "settings" => show_settings_window(app),
        "library" => show_library_window(app),
        "enzyme-library" => show_enzyme_library_window(app),
        "quit" => request_quit(app),
        "close" => close_focused(app),
        "website" | "github" => feedback::open_page(app, id),
        "home" | "check-updates" | "welcome" | "whats-new" | "feedback" | "report-bug" => {
            show_main_window(app);
            let _ = app.emit_to(MAIN_LABEL, "menu", id.to_string());
        }
        // Everything else is for the main window's current tab.
        other => {
            let _ = app.emit_to(MAIN_LABEL, "menu", other.to_string());
        }
    }
}

/// Menu items whose keys the page passes on outside macOS (`MENU_KEYS` in
/// `src/lib/shortcuts.ts`): on Windows the menu never hears a key pressed in the page, as
/// WebView2 keeps it, so the page sends it here.
const PAGE_SHORTCUTS: &[&str] = &["new", "open", "close", "home", "save", "save-as", "add-reads", "library", "settings"];

/// Where both the page and the menu hear a key, one press runs its command once: the
/// second of the two within half a second is skipped. Two presses from the same place
/// both run.
fn shortcut_ran_twice<R: Runtime>(app: &AppHandle<R>, id: &str, from: ShortcutFrom) -> bool {
    if !PAGE_SHORTCUTS.contains(&id) {
        return false;
    }
    let state = app.state::<Shared>();
    let mut st = state.lock().unwrap();
    let now = Instant::now();
    if let Some((last, last_from, at)) = &st.last_shortcut {
        if last == id && *last_from != from && now.duration_since(*at) < Duration::from_millis(500) {
            st.last_shortcut = None;
            return true;
        }
    }
    st.last_shortcut = Some((id.to_string(), from, now));
    false
}

/// A menu item's key, pressed in the page (see `PAGE_SHORTCUTS`).
#[tauri::command]
async fn menu_shortcut(app: AppHandle, id: String) -> Result<(), String> {
    if !PAGE_SHORTCUTS.contains(&id.as_str()) {
        return Err(format!("No menu shortcut \"{id}\""));
    }
    if !shortcut_ran_twice(&app, &id, ShortcutFrom::Page) {
        menu_action(&app, &id);
    }
    Ok(())
}

fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    let windows = app.webview_windows();
    if windows.is_empty() {
        finish_quit(app);
        return;
    }
    {
        let state = app.state::<Shared>();
        state.lock().unwrap().quitting = true;
    }
    // The main window asks about unsaved changes in its tabs before it closes.
    for (_, w) in windows {
        let _ = w.close();
    }
}

/// Every window has closed on the way out: exit, or install the update the user chose to
/// restart for. If that fails, the app stays open and the main window says why.
fn finish_quit<R: Runtime>(app: &AppHandle<R>) {
    if updates::finish_quit(app) {
        app.exit(0);
        return;
    }
    app.state::<Shared>().lock().unwrap().quitting = false;
    show_main_window(app);
}

fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let new = MenuItemBuilder::with_id("new", "New Sequence").accelerator("CmdOrCtrl+N").build(app)?;
    let open = MenuItemBuilder::with_id("open", "Open…").accelerator("CmdOrCtrl+O").build(app)?;
    let close = MenuItemBuilder::with_id("close", "Close Tab").accelerator("CmdOrCtrl+W").build(app)?;
    let home = MenuItemBuilder::with_id("home", "Home: Constructs")
        .accelerator("CmdOrCtrl+Shift+H")
        .build(app)?;
    let save = MenuItemBuilder::with_id("save", "Save").accelerator("CmdOrCtrl+S").build(app)?;
    let save_as = MenuItemBuilder::with_id("save-as", "Save As…")
        .accelerator("CmdOrCtrl+Shift+S")
        .build(app)?;
    let export_gb = MenuItemBuilder::with_id("export-genbank", "Export GenBank…").build(app)?;
    let export_fa = MenuItemBuilder::with_id("export-fasta", "Export FASTA…").build(app)?;
    let add_reads = MenuItemBuilder::with_id("add-reads", "Align Sequencing Reads…")
        .accelerator("CmdOrCtrl+Shift+A")
        .build(app)?;
    let show_map = MenuItemBuilder::with_id("show-map", "Map").accelerator("CmdOrCtrl+1").build(app)?;
    let show_sequence = MenuItemBuilder::with_id("show-sequence", "Sequence")
        .accelerator("CmdOrCtrl+2")
        .build(app)?;
    let show_primers = MenuItemBuilder::with_id("show-primers", "Primers")
        .accelerator("CmdOrCtrl+3")
        .build(app)?;
    let show_reads = MenuItemBuilder::with_id("show-reads", "Sequencing Reads")
        .accelerator("CmdOrCtrl+4")
        .build(app)?;
    let show_info = MenuItemBuilder::with_id("show-info", "Plasmid Info")
        .accelerator("CmdOrCtrl+5")
        .build(app)?;
    let split_view = MenuItemBuilder::with_id("split-view", "Map and Sequence Side by Side").build(app)?;
    let toggle_sidebar = MenuItemBuilder::with_id("toggle-sidebar", "Show or Hide Sidebar").build(app)?;
    let toggle_inspector = MenuItemBuilder::with_id("toggle-inspector", "Show or Hide Inspector").build(app)?;
    // Undo, Redo, Select All and Invert Selection act on the document (its own undo history
    // and sequence selection), so they're ordinary items handled by the page, not the system's.
    let undo = MenuItemBuilder::with_id("undo", "Undo").accelerator("CmdOrCtrl+Z").build(app)?;
    let redo = MenuItemBuilder::with_id("redo", "Redo")
        .accelerator(if cfg!(target_os = "macos") { "CmdOrCtrl+Shift+Z" } else { "CmdOrCtrl+Y" })
        .build(app)?;
    let select_all = MenuItemBuilder::with_id("select-all", "Select All")
        .accelerator("CmdOrCtrl+A")
        .build(app)?;
    let invert_selection = MenuItemBuilder::with_id("invert-selection", "Invert Selection")
        .accelerator("CmdOrCtrl+Shift+I")
        .build(app)?;
    let find = MenuItemBuilder::with_id("find", "Find…").accelerator("CmdOrCtrl+F").build(app)?;
    let reverse_complement = MenuItemBuilder::with_id("reverse-complement", "Reverse Complement").build(app)?;
    let set_origin = MenuItemBuilder::with_id("set-origin", "Set Origin at Cursor").build(app)?;
    let add_feature = MenuItemBuilder::with_id("add-feature", "Add Feature from Selection").build(app)?;
    let add_primer = MenuItemBuilder::with_id("add-primer", "Add Forward Primer…")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let add_reverse_primer = MenuItemBuilder::with_id("add-reverse-primer", "Add Reverse Primer…")
        .accelerator("CmdOrCtrl+Shift+R")
        .build(app)?;
    let detect_features_item = MenuItemBuilder::with_id("detect-features", "Detect Features…").build(app)?;
    let digest = MenuItemBuilder::with_id("digest", "Digest…").build(app)?;
    let simulate_cloning = MenuItemBuilder::with_id("simulate-cloning", "Simulate Cloning…").build(app)?;
    let library = MenuItemBuilder::with_id("library", "Primer Library")
        .accelerator("CmdOrCtrl+Shift+L")
        .build(app)?;
    let enzyme_library = MenuItemBuilder::with_id("enzyme-library", "Enzyme Library").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let check_updates = MenuItemBuilder::with_id("check-updates", "Check for Updates…").build(app)?;
    let welcome = MenuItemBuilder::with_id("welcome", "Welcome to Strandivo…").build(app)?;
    let whats_new = MenuItemBuilder::with_id("whats-new", "What's New…").build(app)?;
    let send_feedback = MenuItemBuilder::with_id("feedback", "Send Feedback…").build(app)?;
    let report_bug = MenuItemBuilder::with_id("report-bug", "Report a Bug…").build(app)?;
    let website = MenuItemBuilder::with_id("website", "Strandivo Website").build(app)?;
    let github = MenuItemBuilder::with_id("github", "Strandivo on GitHub").build(app)?;

    let about = AboutMetadata {
        name: Some(APP_NAME.to_string()),
        version: Some(app.package_info().version.to_string()),
        license: Some("GPL-3.0-or-later".to_string()),
        comments: Some("Plan, build and check your plasmids.".to_string()),
        website: Some("https://strandivo.com".to_string()),
        website_label: Some("strandivo.com".to_string()),
        ..Default::default()
    };

    let mut file = SubmenuBuilder::new(app, "File")
        .item(&new)
        .item(&open)
        .separator()
        .item(&save)
        .item(&save_as)
        .item(&export_gb)
        .item(&export_fa)
        .separator()
        .item(&close);
    if !cfg!(target_os = "macos") {
        let quit = MenuItemBuilder::with_id("quit", "Exit").build(app)?;
        file = file.separator().item(&settings).separator().item(&quit);
    }
    let file = file.build()?;

    let edit = SubmenuBuilder::new(app, "Edit")
        .item(&undo)
        .item(&redo)
        .separator()
        .cut()
        .copy()
        .paste()
        .item(&select_all)
        .item(&invert_selection)
        .separator()
        .item(&find)
        .separator()
        .item(&reverse_complement)
        .item(&set_origin)
        .build()?;

    let view = SubmenuBuilder::new(app, "View")
        .item(&show_map)
        .item(&show_sequence)
        .item(&show_primers)
        .item(&show_reads)
        .item(&show_info)
        .separator()
        .item(&split_view)
        .item(&toggle_sidebar)
        .item(&toggle_inspector)
        .build()?;
    let tools = SubmenuBuilder::new(app, "Tools")
        .item(&add_feature)
        .item(&add_primer)
        .item(&add_reverse_primer)
        .item(&detect_features_item)
        .separator()
        .item(&digest)
        .item(&simulate_cloning)
        .item(&add_reads)
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .item(&home)
        .item(&library)
        .item(&enzyme_library)
        .separator()
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .build()?;

    let mut menu = MenuBuilder::new(app);
    if cfg!(target_os = "macos") {
        let quit = MenuItemBuilder::with_id("quit", format!("Quit {APP_NAME}"))
            .accelerator("CmdOrCtrl+Q")
            .build(app)?;
        let app_menu = SubmenuBuilder::new(app, APP_NAME)
            .about(Some(about))
            .item(&check_updates)
            .item(&welcome)
            .separator()
            .item(&settings)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .item(&quit)
            .build()?;
        menu = menu.item(&app_menu);
        // On a Mac, Welcome and Check for Updates stay in the app's own menu, where 0.2.0
        // put them and its notes say they are.
        let help = SubmenuBuilder::new(app, "Help")
            .item(&send_feedback)
            .item(&report_bug)
            .separator()
            .item(&whats_new)
            .item(&website)
            .item(&github)
            .build()?;
        return menu.item(&file).item(&edit).item(&view).item(&tools).item(&window).item(&help).build();
    }
    let help = SubmenuBuilder::new(app, "Help")
        .item(&send_feedback)
        .item(&report_bug)
        .separator()
        .item(&welcome)
        .item(&check_updates)
        .item(&whats_new)
        .separator()
        .item(&website)
        .item(&github)
        .separator()
        .about(Some(about))
        .build()?;
    menu.item(&file).item(&edit).item(&view).item(&tools).item(&window).item(&help).build()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowInfo {
    kind: &'static str,
    /// For the main window: files to open as tabs (`None` = a new sequence).
    paths: Vec<Option<String>>,
}

#[tauri::command]
fn window_info(window: tauri::Window, state: tauri::State<'_, Shared>) -> Result<WindowInfo, String> {
    Ok(match window.label() {
        SETTINGS_LABEL => WindowInfo { kind: "settings", paths: vec![] },
        LIBRARY_LABEL => WindowInfo { kind: "library", paths: vec![] },
        ENZYMES_LABEL => WindowInfo { kind: "enzymes", paths: vec![] },
        MAIN_LABEL => {
            // The page listens for "open-files" before asking, so later files go to it directly.
            let mut st = state.lock().unwrap();
            st.main_ready = true;
            let paths = st
                .pending
                .drain(..)
                .map(|p| p.map(|p| p.to_string_lossy().into_owned()))
                .collect();
            WindowInfo { kind: "main", paths }
        }
        _ => return Err("Unknown window.".into()),
    })
}

#[derive(Serialize)]
struct ListedFile {
    path: String,
    size: u64,
    /// Milliseconds since 1970.
    modified: f64,
}

fn collect_sequence_files(dir: &Path, depth: usize, out: &mut Vec<ListedFile>) -> std::io::Result<()> {
    if depth > MAX_DEPTH {
        return Ok(());
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if out.len() >= MAX_LISTED {
            return Ok(());
        }
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        // Not followed through symbolic links, so a link back up can't loop.
        let Ok(meta) = entry.metadata() else { continue };
        let path = entry.path();
        if meta.is_dir() {
            // An inaccessible subfolder should not hide its readable siblings.
            let _ = collect_sequence_files(&path, depth + 1, out);
        } else if meta.is_file() {
            let ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if LIBRARY_EXTENSIONS.contains(&ext.as_str()) {
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as f64)
                    .unwrap_or(0.0);
                out.push(ListedFile { path: path.to_string_lossy().into_owned(), size: meta.len(), modified });
            }
        }
    }
    Ok(())
}

/// Sequence files in a library folder and its subfolders.
#[tauri::command]
async fn list_sequence_files(folder: String) -> Result<Vec<ListedFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&folder);
        if !root.is_dir() {
            return Err(format!("{folder} is not a folder (moved or renamed?)"));
        }
        let mut out = Vec::new();
        collect_sequence_files(&root, 0, &mut out)
            .map_err(|e| format!("Could not list {folder}: {e}"))?;
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    })
    .await
    .map_err(|e| format!("Could not list the folder: {e}"))?
}

// Commands that may create windows are async: creating a window from a synchronous
// command can deadlock on Windows.
#[tauri::command]
async fn open_files(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    open_paths(&app, paths.into_iter().map(PathBuf::from).collect());
    Ok(())
}

#[tauri::command]
async fn new_document(app: AppHandle) -> Result<(), String> {
    open_targets(&app, vec![None]);
    Ok(())
}

#[tauri::command]
async fn show_open_dialog(app: AppHandle) -> Result<(), String> {
    prompt_open(&app);
    Ok(())
}

/// Opens Settings, at `tab` if given (as the Info tab's amber link does), like the
/// Enzyme Library's sections: the tab waits here until the window, perhaps still starting,
/// takes it, and a window already open is told to.
#[tauri::command]
async fn open_settings(app: AppHandle, tab: Option<String>) -> Result<(), String> {
    if let Some(ref tab) = tab {
        if !SETTINGS_TABS.contains(&tab.as_str()) {
            return Err("Unknown Settings tab".to_string());
        }
        app.state::<Shared>().lock().unwrap().settings_tab = Some(tab.clone());
    }
    show_settings_window(&app);
    if tab.is_some() {
        let _ = app.emit_to(SETTINGS_LABEL, "settings-tab", ());
    }
    Ok(())
}

#[tauri::command]
fn settings_tab(state: tauri::State<'_, Shared>) -> Option<String> {
    state.lock().unwrap().settings_tab.take()
}

// Other windows reload their own local storage. Keep event names and payloads in
// the shell so a change notification cannot send a menu command or file paths.
#[tauri::command]
fn settings_changed(app: AppHandle) -> tauri::Result<()> {
    app.emit("settings-changed", ())
}

#[tauri::command]
fn primer_library_changed(app: AppHandle) -> tauri::Result<()> {
    app.emit("primer-library-changed", ())
}

#[tauri::command]
async fn open_library(app: AppHandle) -> Result<(), String> {
    show_library_window(&app);
    Ok(())
}

#[tauri::command]
async fn open_enzyme_library(app: AppHandle, section: Option<String>) -> Result<(), String> {
    if let Some(ref section) = section {
        if section != "lab" && section != "personal" {
            return Err("Unknown enzyme library section".to_string());
        }
        app.state::<Shared>().lock().unwrap().enzyme_section = Some(section.clone());
    }
    show_enzyme_library_window(&app);
    if section.is_some() {
        let _ = app.emit_to(ENZYMES_LABEL, "enzyme-library-section", ());
    }
    Ok(())
}

#[tauri::command]
fn enzyme_library_section(state: tauri::State<'_, Shared>) -> Option<String> {
    state.lock().unwrap().enzyme_section.take()
}

#[tauri::command]
fn cancel_quit(app: AppHandle, state: tauri::State<'_, Shared>) {
    state.lock().unwrap().quitting = false;
    updates::quit_cancelled(&app);
}

#[tauri::command]
fn print_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window.print().map_err(|e| e.to_string())
}

#[tauri::command]
fn read_file(path: String) -> Result<tauri::ipc::Response, String> {
    std::fs::read(&path)
        .map(tauri::ipc::Response::new)
        .map_err(|e| format!("Could not read {path}: {e}"))
}

#[tauri::command]
fn write_file(path: String, contents: String) -> Result<(), String> {
    write_atomically(&path, contents.as_bytes())
}

/// Writes bytes (an image) sent as the request's body, so they needn't go through JSON;
/// the path comes in a header, percent-encoded, as headers are ASCII.
#[tauri::command]
fn write_bytes(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the file's bytes".into());
    };
    let path = request
        .headers()
        .get("path")
        .and_then(|v| v.to_str().ok())
        .and_then(percent_decode)
        .ok_or("Expected where to save the file")?;
    write_atomically(&path, bytes)
}

/// `%XX` escapes back to the text they stand for; None if they don't make UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A write or sync error must leave the previous document in place.
fn write_atomically(path: &str, contents: &[u8]) -> Result<(), String> {
    use std::io::Write;
    replace_after_write(path, |file| file.write_all(contents))
}

fn replace_after_write(path: &str, write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>) -> Result<(), String> {
    let target = Path::new(path);
    let folder = target.parent().ok_or("The destination needs a file name.")?;
    // Reserve a fresh name in the destination folder with the usual file permissions.
    // Dropping it on error cleans up only this save, even if another save is in progress.
    let mut tmp = tempfile::Builder::new()
        .prefix(".strandivo-")
        .suffix(".saving")
        .make_in(folder, |p| std::fs::File::create_new(p))
        .map_err(|e| format!("Could not write {path}: {e}"))?;
    write(tmp.as_file_mut())
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|e| format!("Could not write {path}: {e}"))?;
    // Close the file before replacing the destination, including on Windows.
    tmp.into_temp_path().persist(target).map_err(|e| format!("Could not save {path}: {}", e.error))
}

#[tauri::command]
async fn align_reads(request: seqcore_json::AlignRequest) -> Result<seqcore_json::AlignResponse, String> {
    tauri::async_runtime::spawn_blocking(move || seqcore_json::align(request))
        .await
        .map_err(|e| format!("Alignment failed: {e}"))?
}

#[tauri::command]
fn catalog_version() -> &'static str {
    seqcore_json::catalog_version()
}

#[tauri::command]
async fn detect_features(
    request: seqcore_json::DetectRequest,
) -> Result<seqcore_json::DetectResponse, String> {
    tauri::async_runtime::spawn_blocking(move || seqcore_json::detect(request))
        .await
        .map_err(|e| format!("Feature detection failed: {e}"))?
}

fn files_from_args(args: impl IntoIterator<Item = String>) -> Vec<PathBuf> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .collect()
}

/// Installs the TLS provider every HTTPS client uses, before anything can make one: reqwest
/// is built without one and panics building a client otherwise, and release builds abort on
/// a panic. The updater installs the same one, but only once it checks, so 0.3.0 crashed
/// when statistics were sent first. Installing it again does nothing.
pub(crate) fn install_tls_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // Fails only if another thread installed one first, which is just as good.
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First, so a panic anywhere after this is kept for the next launch (crash.rs).
    crash::install();
    install_tls_provider();
    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        // A second launch (e.g. double-clicking another file on Windows) hands its files
        // to the running app instead of starting a new one.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let files = files_from_args(argv.into_iter().skip(1));
            if files.is_empty() {
                show_main_window(app);
            } else {
                open_paths(app, files);
            }
        }));
    }

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .manage(Mutex::new(AppState::default()))
        .manage(updates::SharedUpdates::default())
        .manage(usage::SharedUsage::default())
        .invoke_handler(tauri::generate_handler![
            window_info,
            list_sequence_files,
            open_files,
            new_document,
            show_open_dialog,
            open_settings,
            settings_tab,
            settings_changed,
            primer_library_changed,
            library_files::import_library_files,
            library_files::export_library_file,
            menu_shortcut,
            open_library,
            open_enzyme_library,
            enzyme_library_section,
            app_data::load_app_data,
            app_data::save_app_data,
            app_data::set_aside_app_data,
            appearance::set_window_look,
            cancel_quit,
            read_file,
            write_file,
            write_bytes,
            print_window,
            pdf::save_window_pdf,
            align_reads,
            detect_features,
            catalog_version,
            updates::check_update,
            updates::download_update,
            updates::restart_to_update,
            updates::drop_preview_update,
            updates::open_whats_new,
            updates::take_update_failure,
            crash::take_crash_report,
            feedback::system_info,
            feedback::open_issue,
            feedback::email_feedback,
            feedback::new_issue,
            feedback::open_project_page,
            usage::send_usage
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            crash::set_folder(&handle);
            // Before any window opens, so the first one already has the chosen look.
            appearance::restore(&handle);
            let menu = build_menu(&handle)?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                let id: &str = event.id().as_ref();
                if !shortcut_ran_twice(app, id, ShortcutFrom::Menu) {
                    menu_action(app, id);
                }
            });

            // Files passed on the command line (Windows/Linux "Open with").
            let files = files_from_args(std::env::args().skip(1));
            if !files.is_empty() {
                open_paths(&handle, files);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            let label = window.label().to_string();
            if let WindowEvent::Destroyed = event {
                let quitting = {
                    let state = app.state::<Shared>();
                    let mut st = state.lock().unwrap();
                    if label == MAIN_LABEL {
                        st.main_ready = false;
                    }
                    st.quitting
                };
                let others = app.webview_windows().keys().filter(|l| **l != label).count();
                if quitting && others == 0 {
                    finish_quit(app);
                }
            }
        })
        .build(app_context())
        .expect("error while building the app");

    app.run(|app, event| match event {
        RunEvent::Ready => {
            // Give macOS a moment to deliver files the app was launched with; if none
            // arrive, show the main window on Home.
            let handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(350));
                let h = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if h.webview_windows().is_empty() {
                        show_main_window(&h);
                    }
                });
            });
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        RunEvent::Opened { urls } => {
            let files: Vec<PathBuf> = urls.into_iter().filter_map(|u| u.to_file_path().ok()).collect();
            open_paths(app, files);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { has_visible_windows, .. } => {
            if !has_visible_windows {
                show_main_window(app);
            }
        }
        RunEvent::ExitRequested { code, api, .. } => {
            // On macOS, closing the last window keeps the app running (like other Mac apps);
            // File > New/Open still work from the menu bar.
            let quitting = app.state::<Shared>().lock().unwrap().quitting;
            if code.is_none() && cfg!(target_os = "macos") && !quitting {
                api.prevent_exit();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_permissions_follow_the_calling_webview() {
        use tauri::ipc::Origin;
        let mut context = app_context();
        let acl = context.runtime_authority_mut();
        let remote = Origin::Remote { url: "https://example.org/".parse().unwrap() };
        // Check the permissions resolved by Tauri, including overlapping capabilities
        // and plugin defaults, without opening a window or invoking an operation.
        let check = |commands: &[&str], allowed: &[&str]| {
            for &cmd in commands {
                for label in [MAIN_LABEL, SETTINGS_LABEL, LIBRARY_LABEL, ENZYMES_LABEL, "unknown"] {
                    let local = acl.resolve_access(cmd, label, label, &Origin::Local);
                    assert_eq!(local.is_some(), allowed.contains(&label), "{cmd} in {label}");
                    assert!(acl.resolve_access(cmd, label, label, &remote).is_none(), "{cmd} from remote content");
                    assert!(acl.resolve_access(cmd, label, "child", &Origin::Local).is_none(), "{cmd} in child");
                }
            }
        };
        check(
            &["window_info", "menu_shortcut", "set_window_look", "plugin:event|listen", "plugin:event|unlisten"],
            &[MAIN_LABEL, SETTINGS_LABEL, LIBRARY_LABEL, ENZYMES_LABEL],
        );
        check(
            &[
                "read_file", "write_file", "write_bytes", "list_sequence_files", "open_files", "save_window_pdf", "print_window",
                "new_document", "show_open_dialog", "cancel_quit", "open_settings", "open_library", "align_reads", "detect_features",
                "catalog_version", "check_update", "download_update", "restart_to_update", "drop_preview_update", "open_whats_new",
                "take_update_failure", "take_crash_report", "system_info", "open_issue", "email_feedback", "new_issue", "send_usage",
                "plugin:dialog|open", "plugin:dialog|save", "plugin:dialog|message", "plugin:window|close", "plugin:window|destroy",
                "plugin:window|start_dragging", "plugin:menu|new", "plugin:menu|popup", "plugin:image|new", "plugin:resources|close",
                "plugin:app|version", "plugin:window|set_title", "plugin:window|internal_toggle_maximize",
            ],
            &[MAIN_LABEL],
        );
        check(&["settings_tab"], &[SETTINGS_LABEL]);
        check(&["settings_changed", "open_project_page"], &[MAIN_LABEL, SETTINGS_LABEL]);
        check(&["primer_library_changed"], &[MAIN_LABEL, LIBRARY_LABEL]);
        check(&["import_library_files", "export_library_file"], &[LIBRARY_LABEL, ENZYMES_LABEL]);
        check(&["enzyme_library_section"], &[ENZYMES_LABEL]);
        check(&["load_app_data", "save_app_data", "set_aside_app_data", "open_enzyme_library"], &[MAIN_LABEL, ENZYMES_LABEL]);
        check(&["plugin:event|emit", "plugin:event|emit_to", "plugin:opener|open_path", "plugin:updater|install"], &[]);
    }

    #[test]
    fn percent_decoding_gives_back_what_encodeuricomponent_encoded() {
        // encodeURIComponent("/Users/Jaśkołowski/Mój plik 50%.png")
        let encoded = "%2FUsers%2FJa%C5%9Bko%C5%82owski%2FM%C3%B3j%20plik%2050%25.png";
        assert_eq!(percent_decode(encoded).as_deref(), Some("/Users/Jaśkołowski/Mój plik 50%.png"));
        assert_eq!(percent_decode("C%3A%5Cfigures%5Cnb.svg").as_deref(), Some("C:\\figures\\nb.svg"));
        assert_eq!(percent_decode("plain").as_deref(), Some("plain"));
        assert_eq!(percent_decode("cut%2"), None);
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("%C5"), None);
    }

    #[test]
    fn an_unavailable_library_folder_is_not_an_empty_listing() {
        let dir = std::env::temp_dir().join(format!("strandivo-list-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let mut files = Vec::new();
        collect_sequence_files(&dir, 0, &mut files).unwrap();
        assert!(files.is_empty());
        std::fs::remove_dir(&dir).unwrap();
        assert!(collect_sequence_files(&dir, 0, &mut files).is_err());
    }

    #[test]
    fn a_save_leaves_existing_staging_files_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.gb");
        let other = dir.path().join(".edited.gb.saving");
        std::fs::write(&path, "old").unwrap();
        std::fs::write(&other, "previous attempt").unwrap();
        write_atomically(path.to_str().unwrap(), b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(std::fs::read(&other).unwrap(), b"previous attempt");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_failed_save_preserves_the_destination_and_cleans_up_its_own_file() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.gb");
        std::fs::write(&path, "original").unwrap();
        let result = replace_after_write(path.to_str().unwrap(), |file| {
            file.write_all(b"partial")?;
            assert_eq!(std::fs::read(&path)?, b"original");
            Err(std::io::Error::other("simulated disk error"))
        });
        assert!(result.unwrap_err().contains("simulated disk error"));
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        // A successful write can still fail at the final rename.
        let blocked = dir.path().join("folder");
        std::fs::create_dir(&blocked).unwrap();
        assert!(write_atomically(blocked.to_str().unwrap(), b"new").is_err());
        assert!(blocked.is_dir());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn overlapping_saves_do_not_share_a_temporary_file() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.gb");
        let name = path.to_str().unwrap();
        replace_after_write(name, |file| {
            file.write_all(b"first")?;
            write_atomically(name, b"second").unwrap();
            file.write_all(b" finished")?;
            assert_eq!(std::fs::read(&path)?, b"second");
            Ok(())
        })
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first finished");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn bytes_are_written_whole_and_nothing_is_left_beside_them() {
        let dir = std::env::temp_dir().join(format!("strandivo-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("figure.png");
        let png = [0x89u8, b'P', b'N', b'G', 0, 255];
        write_atomically(path.to_str().unwrap(), &png).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), png);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
