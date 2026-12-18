// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

//! Saves the current window's print layout directly to a PDF file using each platform's
//! native webview printing engine (an NSPrintOperation from WKWebView on macOS, in
//! `pdf_macos.rs`; WebView2's PrintToPdf on Windows, in `pdf_windows.rs`; WebKitGTK's
//! PrintOperation on Linux). The page's `@media print` styles control what is rendered, so
//! no second layout engine is added.
//!
//! The engine writes beside the destination, as `write_atomically` in `lib.rs` does, and the
//! file is moved into place only once it holds something, so a failed export never leaves a
//! half-written PDF or removes an older file of the same name.
//!
//! The interface shows an error after "Couldn't save the PDF: ", so a message here says what
//! happened without saying again that saving failed, and ends in a full stop of its own, not
//! a path: the interface puts one after a message without.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::Duration;

#[cfg(target_os = "macos")]
#[path = "pdf_macos.rs"]
mod pdf_macos;
#[cfg(windows)]
#[path = "pdf_windows.rs"]
mod pdf_windows;

/// How long to wait for the engine to say it has finished. Stopping the wait doesn't stop
/// the operating system's job, but what it writes later never reaches the destination: it
/// goes to a dot-prefixed file (hidden on macOS and Linux) until the engine answers.
const FINISH_WITHIN: Duration = Duration::from_secs(120);
const TIMED_OUT: &str = "No answer from the system after 2 minutes, so Strandivo stopped waiting. Nothing was saved.";

#[derive(Debug, Clone, Copy, PartialEq)]
struct PaperSpec {
    width_pt: f64,
    height_pt: f64,
    width_in: f64,
    height_in: f64,
    gtk_name: &'static str,
}

fn paper_spec(paper: &str) -> Result<PaperSpec, String> {
    match paper {
        "a4" => Ok(PaperSpec {
            width_pt: 595.28,
            height_pt: 841.89,
            width_in: 8.27,
            height_in: 11.69,
            gtk_name: "iso_a4",
        }),
        "letter" => Ok(PaperSpec {
            width_pt: 612.0,
            height_pt: 792.0,
            width_in: 8.5,
            height_in: 11.0,
            gtk_name: "na_letter",
        }),
        other => Err(format!("Unsupported paper size: {other}.")),
    }
}

/// The path as given (spaces at either end are part of a file's name), if it names a file
/// in a folder that exists.
fn destination(path: &str) -> Result<PathBuf, String> {
    if path.is_empty() {
        return Err("No destination path was provided.".into());
    }
    let target = PathBuf::from(path);
    if !target.is_absolute() {
        return Err(format!("The destination {path} isn't a full path."));
    }
    if target.file_name().is_none() {
        return Err(format!("The destination {path} doesn't name a file."));
    }
    match target.parent() {
        Some(parent) if parent.is_dir() => Ok(target),
        Some(parent) => Err(format!("The folder {} doesn't exist.", parent.display())),
        None => Err(format!("The destination {path} doesn't name a file.")),
    }
}

/// Counts this run's exports, so each has a staging file of its own.
static EXPORTS: AtomicU64 = AtomicU64::new(0);

/// Each export gets a dot-prefixed name beside its target (hidden on macOS and Linux).
/// A late job can write after a retry. Skip existing names even if a process ID was reused.
fn next_staging_path(target: &Path) -> Result<PathBuf, String> {
    available_staging_path(target, &EXPORTS)
}

fn available_staging_path(target: &Path, counter: &AtomicU64) -> Result<PathBuf, String> {
    let name = target.file_name().ok_or("The destination needs a file name.")?.to_string_lossy();
    loop {
        let export = counter.fetch_add(1, Ordering::Relaxed);
        let staging = target.with_file_name(format!(".{name}.{}-{export}.saving", std::process::id()));
        match std::fs::symlink_metadata(&staging) {
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(staging),
            Err(e) => return Err(format!("Could not check the temporary file: {e}.")),
        }
    }
}

/// What the engine said, or that it said nothing in time.
#[derive(Debug)]
enum Outcome {
    Done,
    Failed(String),
    TimedOut(Option<std::thread::JoinHandle<()>>),
}

/// Moves a finished PDF into place, or clears what a failed one left. After a timeout the
/// engine may still be writing, so only the thread waiting for its answer can clean up.
fn finish(outcome: Outcome, staging: &Path, target: &Path) -> Result<(), String> {
    match outcome {
        Outcome::Done => {}
        Outcome::Failed(e) => {
            let _ = std::fs::remove_file(staging);
            return Err(e);
        }
        Outcome::TimedOut(cleanup) => {
            drop(cleanup); // Detach the late cleanup without waiting for the engine again.
            return Err(TIMED_OUT.into());
        }
    }
    let written = std::fs::metadata(staging).map(|m| m.is_file() && m.len() > 0).unwrap_or(false);
    if !written {
        let _ = std::fs::remove_file(staging);
        return Err("The system finished without writing the file.".into());
    }
    // Do not leave a second copy beside the destination if replacement fails.
    std::fs::rename(staging, target).map_err(|e| {
        let _ = std::fs::remove_file(staging);
        let advice = if cfg!(windows) { " If another program has the file open, close it and try again." } else { "" };
        format!("Could not move the file into place.{advice} {e}.")
    })
}

/// The engine still owns the file on timeout. Wait for a late answer or a dropped
/// sender off the main thread. If a thread cannot start, leave the file alone.
fn wait_for_export(rx: mpsc::Receiver<Result<(), String>>, staging: PathBuf, wait: Duration) -> Outcome {
    match rx.recv_timeout(wait) {
        Ok(Ok(())) => Outcome::Done,
        Ok(Err(e)) => Outcome::Failed(e),
        Err(mpsc::RecvTimeoutError::Disconnected) => Outcome::Failed("The export stopped without finishing.".into()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let cleanup = std::thread::Builder::new().spawn(move || {
                let _ = rx.recv();
                let _ = std::fs::remove_file(staging);
            });
            Outcome::TimedOut(cleanup.ok())
        }
    }
}

/// `async` on purpose: Tauri runs a plain `fn` command on the main thread (the `async`
/// option in tauri-macros' documentation), where the wait below would hold the thread the
/// engines answer on, and every export would end at the timeout.
#[tauri::command]
pub async fn save_window_pdf(window: tauri::WebviewWindow, path: String, paper: String) -> Result<(), String> {
    let spec = paper_spec(&paper)?;
    let target = destination(&path)?;
    let staging = next_staging_path(&target)?;
    let staging_text = staging.to_str().ok_or("The destination path isn't valid text.")?.to_string();
    let (tx, rx) = mpsc::channel::<Result<(), String>>();

    dispatch_pdf(window, staging_text, spec, tx)?;

    let late = staging.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || wait_for_export(rx, late, FINISH_WITHIN))
        .await
        .map_err(|e| format!("The export stopped: {e}"))?;
    finish(outcome, &staging, &target)
}

#[cfg(target_os = "macos")]
fn dispatch_pdf(
    window: tauri::WebviewWindow,
    path: String,
    spec: PaperSpec,
    tx: mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    window
        .with_webview(move |wv| {
            // SAFETY: Tauri hands over its WKWebView, alive for this call, on the main thread.
            let webview = unsafe { &*(wv.inner() as *const objc2_web_kit::WKWebView) };
            // The delegate gets one sender; an error before the operation starts uses the other.
            if let Err(e) = pdf_macos::start(webview, &path, spec.width_pt, spec.height_pt, tx.clone()) {
                let _ = tx.send(Err(e));
            }
        })
        .map_err(|e| format!("The window couldn't be reached: {e}"))
}

#[cfg(windows)]
fn dispatch_pdf(
    window: tauri::WebviewWindow,
    path: String,
    spec: PaperSpec,
    tx: mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    window
        .with_webview(move |wv| {
            // The completion handler gets one sender; an error before the job starts uses the other.
            if let Err(e) = pdf_windows::start(&wv.controller(), &wv.environment(), &path, spec.width_in, spec.height_in, tx.clone()) {
                let _ = tx.send(Err(e));
            }
        })
        .map_err(|e| format!("The window couldn't be reached: {e}"))
}

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn dispatch_pdf(
    window: tauri::WebviewWindow,
    path: String,
    spec: PaperSpec,
    tx: mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    use std::cell::RefCell;
    use std::rc::Rc;
    use webkit2gtk::PrintOperationExt;

    window
        .with_webview(move |wv| {
            let webview = wv.inner();
            let op = webkit2gtk::PrintOperation::new(&webview);
            let settings = gtk::PrintSettings::new();
            // We expect the file backend's name to match GTK's translation on this desktop.
            // This still needs checking on Linux, including a non-English desktop.
            let file_printer = gtk::glib::dgettext(Some("gtk30"), "Print to File");
            settings.set_printer(&file_printer);
            settings.set("output-file-format", Some("pdf"));
            settings.set("output-uri", Some(&file_uri(&path)));

            let setup = gtk::PageSetup::new();
            let paper_size = gtk::PaperSize::new(Some(spec.gtk_name));
            setup.set_paper_size(&paper_size);
            setup.set_top_margin(0.0, gtk::Unit::Mm);
            setup.set_bottom_margin(0.0, gtk::Unit::Mm);
            setup.set_left_margin(0.0, gtk::Unit::Mm);
            setup.set_right_margin(0.0, gtk::Unit::Mm);

            op.set_print_settings(&settings);
            op.set_page_setup(&setup);

            // Whichever of "failed" and "finished" comes first answers; the other finds no sender.
            let tx_done = Rc::new(RefCell::new(Some(tx)));
            let tx_fail = Rc::clone(&tx_done);
            op.connect_finished(move |_| {
                if let Some(sender) = tx_done.borrow_mut().take() {
                    let _ = sender.send(Ok(()));
                }
            });
            op.connect_failed(move |_, err| {
                if let Some(sender) = tx_fail.borrow_mut().take() {
                    let _ = sender.send(Err(format!("WebKitGTK couldn't write the file: {err}")));
                }
            });
            op.print();
        })
        .map_err(|e| format!("The window couldn't be reached: {e}"))
}

#[cfg(not(any(
    target_os = "macos",
    windows,
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
)))]
fn dispatch_pdf(
    _window: tauri::WebviewWindow,
    _path: String,
    _spec: PaperSpec,
    tx: mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    let _ = tx.send(Err("Saving a PDF directly isn't available on this system.".into()));
    Ok(())
}

/// Percent-encodes an absolute filesystem path into a `file://` URI for GTK's `output-uri`.
#[cfg_attr(
    not(any(target_os = "linux", target_os = "dragonfly", target_os = "freebsd", target_os = "openbsd", target_os = "netbsd", test)),
    allow(dead_code)
)]
fn file_uri(path: &str) -> String {
    let mut out = String::from("file://");
    for byte in path.as_bytes() {
        let b = *byte;
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("strandivo-pdf-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn paper_specs_cover_a4_and_letter_and_reject_unknown() {
        let a4 = paper_spec("a4").unwrap();
        assert_eq!(a4.gtk_name, "iso_a4");
        assert!((a4.width_in - 8.27).abs() < 0.01);
        let letter = paper_spec("letter").unwrap();
        assert_eq!(letter.gtk_name, "na_letter");
        assert_eq!(letter.width_in, 8.5);
        assert_eq!(letter.height_in, 11.0);
        assert!(paper_spec("tabloid").is_err());
    }

    #[test]
    fn file_uri_encodes_spaces_and_special_characters() {
        assert_eq!(
            file_uri("/tmp/pUC19 PCR (F & R) #1.pdf"),
            "file:///tmp/pUC19%20PCR%20%28F%20%26%20R%29%20%231.pdf"
        );
        assert_eq!(file_uri("/tmp/é.pdf"), "file:///tmp/%C3%A9.pdf");
    }

    #[test]
    fn destination_keeps_spaces_and_needs_a_full_path_in_a_folder_that_exists() {
        let dir = scratch("dest");
        let spaced = dir.join(" plan .pdf");
        let given = spaced.to_str().unwrap();
        assert_eq!(destination(given).unwrap(), spaced, "spaces at the ends are part of the name");
        assert!(destination("").is_err());
        assert_eq!(destination("plan.pdf").unwrap_err(), "The destination plan.pdf isn't a full path.");
        let missing = dir.join("missing");
        assert_eq!(
            destination(missing.join("plan.pdf").to_str().unwrap()).unwrap_err(),
            format!("The folder {} doesn't exist.", missing.display())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn each_export_stages_beside_the_destination_under_its_own_name() {
        let dir = scratch("names");
        let target = dir.join("PCR plan.pdf");
        let staging = next_staging_path(&target).unwrap();
        assert_eq!(staging.parent(), Some(dir.as_path()));
        let name = staging.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with(&format!(".PCR plan.pdf.{}-", std::process::id())));
        assert!(name.ends_with(".saving"));
        assert_ne!(staging, next_staging_path(&target).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_existing_temporary_file_survives_a_reused_process_id() {
        let dir = scratch("reuse");
        let target = dir.join("plan.pdf");
        let previous = available_staging_path(&target, &AtomicU64::new(0)).unwrap();
        std::fs::write(&previous, b"earlier job").unwrap();
        let next = available_staging_path(&target, &AtomicU64::new(0)).unwrap();
        assert_ne!(next, previous);
        assert_eq!(std::fs::read(&previous).unwrap(), b"earlier job");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_finished_pdf_replaces_the_destination() {
        let dir = scratch("done");
        let target = dir.join("plan.pdf");
        std::fs::write(&target, b"older").unwrap();
        let staging = next_staging_path(&target).unwrap();
        std::fs::write(&staging, b"%PDF-1.7").unwrap();
        finish(Outcome::Done, &staging, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"%PDF-1.7");
        assert!(!staging.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_or_empty_export_keeps_the_older_file() {
        let dir = scratch("fail");
        let target = dir.join("plan.pdf");
        std::fs::write(&target, b"older").unwrap();
        let staging = next_staging_path(&target).unwrap();

        std::fs::write(&staging, b"half").unwrap();
        assert_eq!(finish(Outcome::Failed("engine said no".into()), &staging, &target).unwrap_err(), "engine said no");
        assert!(!staging.exists(), "a failed export's partial file is removed");

        std::fs::write(&staging, b"").unwrap();
        assert!(finish(Outcome::Done, &staging, &target).unwrap_err().contains("without writing"));
        assert!(!staging.exists());

        assert!(finish(Outcome::Done, &staging, &target).unwrap_err().contains("without writing"), "no file at all");
        assert_eq!(std::fs::read(&target).unwrap(), b"older");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pdf_that_cant_be_put_in_place_is_removed_and_says_what_to_do() {
        let dir = scratch("locked");
        // A folder in the way stands in for a file Windows won't let go of.
        let target = dir.join("plan.pdf");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("inside"), b"").unwrap();
        let staging = next_staging_path(&target).unwrap();
        std::fs::write(&staging, b"%PDF-1.7").unwrap();
        let message = finish(Outcome::Done, &staging, &target).unwrap_err();
        assert!(message.starts_with("Could not move the file into place."), "{message}");
        assert_eq!(message.contains("another program"), cfg!(windows), "{message}");
        assert!(!staging.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_pdf_keeps_its_contents_and_can_be_retried() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = scratch("exclusive");
        let target = dir.join("plan.pdf");
        std::fs::write(&target, b"original").unwrap();
        let locked = std::fs::OpenOptions::new().read(true).share_mode(0).open(&target).unwrap();
        let staging = next_staging_path(&target).unwrap();
        std::fs::write(&staging, b"replacement").unwrap();
        assert!(finish(Outcome::Done, &staging, &target).unwrap_err().contains("another program"));
        assert!(!staging.exists());
        drop(locked);
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        let retry = next_staging_path(&target).unwrap();
        std::fs::write(&retry, b"replacement").unwrap();
        finish(Outcome::Done, &retry, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"replacement");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_late_answer_only_cleans_its_own_file_after_a_retry() {
        let dir = scratch("timeout");
        let target = dir.join("plan.pdf");
        for late_success in [true, false] {
            let staging = next_staging_path(&target).unwrap();
            std::fs::write(&staging, b"still writing").unwrap();
            let (tx, rx) = mpsc::channel();
            let mut outcome = wait_for_export(rx, staging.clone(), Duration::from_millis(50));
            let Outcome::TimedOut(cleanup) = &mut outcome else { panic!("expected a timeout") };
            let waiting = cleanup.take().expect("cleanup thread");
            assert_eq!(finish(outcome, &staging, &target).unwrap_err(), TIMED_OUT);
            assert!(staging.exists());

            let retry = next_staging_path(&target).unwrap();
            assert_ne!(retry, staging);
            std::fs::write(&retry, b"retry").unwrap();
            let (new_tx, new_rx) = mpsc::channel();
            new_tx.send(Ok(())).unwrap();
            finish(wait_for_export(new_rx, retry.clone(), FINISH_WITHIN), &retry, &target).unwrap();
            if late_success {
                tx.send(Ok(())).unwrap();
            } else {
                drop(tx);
            }
            waiting.join().unwrap();
            assert!(!staging.exists());
            assert_eq!(std::fs::read(&target).unwrap(), b"retry");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
