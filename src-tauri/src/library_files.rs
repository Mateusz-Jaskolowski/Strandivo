// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

//! A library imports or exports in one request. Only the native picker supplies paths.
//! Do not keep a grant after the dialog or accept a path back from the page.

use crate::{write_atomically, ENZYMES_LABEL, LIBRARY_LABEL};
use serde::Serialize;
use std::path::Path;
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
pub struct LibraryFile {
    name: String,
    text: String,
}

fn read_text(path: &Path) -> Result<LibraryFile, String> {
    let name = path.file_name().ok_or("Expected a file name.")?.to_string_lossy().into_owned();
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read {name}: {e}"))?;
    // Match the browser's TextDecoder, including its handling of a leading UTF-8 BOM.
    let text = String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).into_owned();
    Ok(LibraryFile { name, text })
}

#[tauri::command]
pub async fn import_library_files(window: tauri::Window) -> Result<Vec<LibraryFile>, String> {
    let (title, extensions): (_, &[&str]) = match window.label() {
        LIBRARY_LABEL => ("Primer list", &["txt", "tsv", "csv", "fasta", "fa"]),
        ENZYMES_LABEL => ("Enzyme library", &["json", "tsv", "txt", "csv"]),
        _ => return Err("Expected a library window.".into()),
    };
    let dialog = window.dialog().file().set_title(title).add_filter(title, extensions);
    #[cfg(any(windows, target_os = "macos"))]
    let dialog = dialog.set_parent(&window);
    dialog
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|file| {
            let path = file.into_path().map_err(|e| e.to_string())?;
            read_text(&path)
        })
        .collect()
}

fn save_text(path: &Path, table: &str, json: Option<&str>) -> Result<(), String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or_default();
    let text = if ext.eq_ignore_ascii_case("tsv") || ext.eq_ignore_ascii_case("txt") {
        table
    } else {
        json.unwrap_or(table)
    };
    write_atomically(path.to_str().ok_or("The file name isn't valid UTF-8.")?, text.as_bytes())
}

#[tauri::command]
pub async fn export_library_file(window: tauri::Window, table: String, json: Option<String>) -> Result<bool, String> {
    let dialog = window.dialog().file().set_parent(&window);
    let dialog = match window.label() {
        LIBRARY_LABEL if json.is_none() => dialog
            .set_file_name("Primer library.tsv")
            .add_filter("Tab-separated text", &["tsv", "txt"]),
        ENZYMES_LABEL if json.is_some() => dialog
            .set_file_name("Enzyme library.json")
            .add_filter("Enzyme library", &["json"])
            .add_filter("Tab-separated text (spreadsheets)", &["tsv", "txt"]),
        _ => return Err("Unexpected library format.".into()),
    };
    let Some(file) = dialog.blocking_save_file() else {
        return Ok(false);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    save_text(&path, &table, json.as_deref())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_import_returns_only_the_name_and_decoded_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Stock µ.tsv");
        std::fs::write(&path, b"\xef\xbb\xbfhello\t\xff").unwrap();
        let file = read_text(&path).unwrap();
        assert_eq!(file.name, "Stock µ.tsv");
        assert_eq!(file.text, "hello\t�");
    }

    #[test]
    fn library_export_uses_the_selected_extension_and_replaces_only_that_file() {
        let dir = tempfile::tempdir().unwrap();
        for (name, json, expected) in [
            ("primers.tsv", None, "table"),
            ("primers", None, "table"),
            ("enzymes.TXT", Some("{}"), "table"),
            ("enzymes.tsv", Some("{}"), "table"),
            ("enzymes.json", Some("{}"), "{}"),
            ("enzymes", Some("{}"), "{}"),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, "old").unwrap();
            save_text(&path, "table", json).unwrap();
            assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
        }
    }
}
