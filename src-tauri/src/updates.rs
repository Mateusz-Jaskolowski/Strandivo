// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

//! Updating from inside the app (part 2 of docs/updates-feedback-usage-plan.md).
//!
//! The page asks whether there is an update and has it downloaded, but never installs it:
//! `restart_to_update` only quits the way ⌘Q does, so the main window asks about unsaved
//! tabs first, and the update is installed once the last window has gone (`finish_quit`).
//! If the user cancels that quit, the download stays here for the next "Restart".
//! That is also why the updater plugin's own commands aren't in the capability: the page
//! has no way to install anything itself.
//!
//! With Include preview updates on, the page asks for the preview feed, which also offers
//! a newer release candidate. Only the address differs: a candidate is signed with the same
//! key, verified the same way and installed by the same Restart.

use std::sync::Mutex;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

/// Each version's notes on the website (`changesUrl` in src/lib/changelog.ts says the same).
const CHANGES: &str = "https://strandivo.com/changes";

/// A release candidate's notes, on its GitHub release, as the website lists releases only
/// (`releaseUrl` in src/lib/changelog.ts says the same).
const RELEASES: &str = "https://github.com/Mateusz-Jaskolowski/Strandivo/releases/tag";

/// The preview feed: the newest of the release and the published release candidates. It is
/// the stable endpoint in tauri.conf.json with another path, so it is on the same host.
const PREVIEW_ENDPOINT: &str = "https://updates.strandivo.com/preview.json?target={{target}}&arch={{arch}}&version={{current_version}}";

#[derive(Default)]
pub struct UpdateState {
    /// The update the last check found, and its bytes once downloaded and verified.
    found: Option<(Update, Option<Vec<u8>>)>,
    /// The user chose Restart: install when the last window closes.
    install_on_quit: bool,
    /// Why the last install failed, for the main window to say when it opens again.
    failed: Option<String>,
}

pub type SharedUpdates = Mutex<UpdateState>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current_version: String,
    /// The release's notes from latest.json (a link to the release page).
    notes: Option<String>,
    /// Whether it is already downloaded, so Restart needs no wait.
    ready: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

/// Why this copy can't update itself, if it can't. A development build isn't a bundle.
/// A .deb is updated with the release's .deb (`linux-x86_64-deb` in latest.json), which the
/// plugin installs with `pkexec dpkg -i`, so the system asks for the user's password. No
/// .rpm is built, so an .rpm someone made themselves would otherwise get the AppImage.
fn unsupported() -> Option<&'static str> {
    if cfg!(debug_assertions) {
        return Some("Development builds don't update themselves.");
    }
    match tauri::utils::platform::bundle_type() {
        Some(BundleType::App | BundleType::Nsis | BundleType::AppImage | BundleType::Deb) => None,
        Some(BundleType::Rpm) => {
            Some("Strandivo was installed as an .rpm package, so it can't update itself. Download the new version from strandivo.com.")
        }
        _ => Some("This copy of Strandivo can't update itself. Download the new version from strandivo.com."),
    }
}

/// What went wrong, in words for the user: a network error says only that, as its own text
/// is a URL and a library's message.
fn failure(doing: &str, e: tauri_plugin_updater::Error) -> String {
    match e {
        tauri_plugin_updater::Error::Reqwest(_) | tauri_plugin_updater::Error::Network(_) => {
            format!("Couldn't {doing}: Strandivo couldn't reach the internet, or the server didn't answer.")
        }
        e => format!("Couldn't {doing}: {e}"),
    }
}

/// Whether a version is a release candidate (0.7.0-rc.1), offered only on the preview feed.
fn is_preview(version: &str) -> bool {
    is_version(version) && version.contains('-')
}

/// Asks updates.strandivo.com for a newer version. `None` when this is the latest.
/// `preview` asks the preview feed, which offers a newer release candidate too.
#[tauri::command]
pub async fn check_update<R: Runtime>(app: AppHandle<R>, preview: bool) -> Result<Option<UpdateInfo>, String> {
    if let Some(why) = unsupported() {
        return Err(why.to_string());
    }
    let updater = if preview {
        let url = tauri::Url::parse(PREVIEW_ENDPOINT).map_err(|e| e.to_string())?;
        app.updater_builder().endpoints(vec![url]).and_then(|b| b.build())
    } else {
        app.updater()
    }
    .map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| failure("check for updates", e))?;
    let state = app.state::<SharedUpdates>();
    let mut st = state.lock().unwrap();
    let Some(update) = update else {
        st.found = None;
        return Ok(None);
    };
    // Keep a download of the same version; a newer one replaces it.
    let ready = match &st.found {
        Some((old, Some(_))) if old.version == update.version => true,
        _ => {
            st.found = Some((update.clone(), None));
            false
        }
    };
    Ok(Some(UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        ready,
    }))
}

/// Downloads the update the last check found, telling the page how far it has got. The
/// plugin checks the signature against the public key in tauri.conf.json before keeping it.
#[tauri::command]
pub async fn download_update<R: Runtime>(app: AppHandle<R>, on_progress: Channel<Progress>) -> Result<(), String> {
    let update = {
        let state = app.state::<SharedUpdates>();
        let st = state.lock().unwrap();
        match &st.found {
            Some((_, Some(_))) => return Ok(()),
            Some((u, None)) => u.clone(),
            None => return Err("There is no update to download.".into()),
        }
    };
    let mut downloaded: u64 = 0;
    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                let _ = on_progress.send(Progress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| failure("download the update", e))?;
    let state = app.state::<SharedUpdates>();
    let mut st = state.lock().unwrap();
    if let Some((u, slot)) = st.found.as_mut() {
        if u.version == update.version {
            *slot = Some(bytes);
        }
    }
    Ok(())
}

/// Preview updates were turned off: forgets a release candidate the last check found, and
/// its download, so Restart can't install it. A release found stays.
#[tauri::command]
pub fn drop_preview_update<R: Runtime>(app: AppHandle<R>) {
    let state = app.state::<SharedUpdates>();
    let mut st = state.lock().unwrap();
    if st.found.as_ref().is_some_and(|(u, _)| is_preview(&u.version)) {
        st.found = None;
        st.install_on_quit = false;
    }
}

/// Quits to install the downloaded update, asking about unsaved tabs first.
#[tauri::command]
pub fn restart_to_update<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    {
        let state = app.state::<SharedUpdates>();
        let mut st = state.lock().unwrap();
        if !matches!(st.found, Some((_, Some(_)))) {
            return Err("The update hasn't been downloaded yet.".into());
        }
        st.install_on_quit = true;
    }
    super::request_quit(&app);
    Ok(())
}

/// Whether `v` is a version as releases write it (0.3.0, 0.3.0-rc.1), so it can go in an
/// address as it is.
fn is_version(v: &str) -> bool {
    let (core, pre) = v.split_once('-').unwrap_or((v, ""));
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && (v.len() == core.len() || (!pre.is_empty() && pre.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')))
}

/// Where a version's notes are: strandivo.com, or a release candidate's GitHub release.
fn notes_url(version: &str) -> String {
    if is_preview(version) {
        format!("{RELEASES}/v{version}")
    } else {
        format!("{CHANGES}#v{version}")
    }
}

/// Opens a version's notes in the browser. The page passes only a version, which is
/// checked, so this can't be used to open any other address.
#[tauri::command]
pub fn open_whats_new<R: Runtime>(app: AppHandle<R>, version: String) -> Result<(), String> {
    if !is_version(&version) {
        return Err(format!("\"{version}\" isn't a version."));
    }
    app.opener().open_url(notes_url(&version), None::<&str>).map_err(|e| e.to_string())
}

/// Why the last install failed, once.
#[tauri::command]
pub fn take_update_failure<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    app.state::<SharedUpdates>().lock().unwrap().failed.take()
}

/// A quit was cancelled (an unsaved tab): keep the download, but don't install on the
/// next ordinary quit, which the user didn't ask to restart.
pub fn quit_cancelled<R: Runtime>(app: &AppHandle<R>) {
    app.state::<SharedUpdates>().lock().unwrap().install_on_quit = false;
}

/// The last window has closed on the way out. Installs the update if the user chose
/// Restart and starts the new version; returns false if it couldn't, so the app stays
/// open and says why.
pub fn finish_quit<R: Runtime>(app: &AppHandle<R>) -> bool {
    let pending = {
        let state = app.state::<SharedUpdates>();
        let mut st = state.lock().unwrap();
        if !std::mem::take(&mut st.install_on_quit) {
            return true;
        }
        match st.found.take() {
            Some((u, Some(bytes))) => (u, bytes),
            other => {
                st.found = other;
                return true;
            }
        }
    };
    let (update, bytes) = pending;
    // On Windows this starts the installer, which opens the new version, and exits.
    match update.install(&bytes) {
        Ok(()) => app.restart(),
        Err(e) => {
            let state = app.state::<SharedUpdates>();
            let mut st = state.lock().unwrap();
            st.failed = Some(format!("Couldn't install Strandivo {}: {e}", update.version));
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{is_preview, is_version, notes_url, PREVIEW_ENDPOINT};

    #[test]
    fn only_versions_reach_the_address() {
        for ok in ["0.3.0", "10.20.30", "0.3.0-rc.1", "1.0.0-beta-2"] {
            assert!(is_version(ok), "{ok}");
        }
        for bad in ["", "0.3", "0.3.0.1", "v0.3.0", "0.3.0-", "0.3.0/../x", "0.3.0#a", "0.3.0-a b", "a.b.c"] {
            assert!(!is_version(bad), "{bad}");
        }
    }

    #[test]
    fn a_candidates_notes_are_on_github() {
        assert_eq!(notes_url("0.6.0"), "https://strandivo.com/changes#v0.6.0");
        assert_eq!(notes_url("0.7.0-rc.1"), "https://github.com/Mateusz-Jaskolowski/Strandivo/releases/tag/v0.7.0-rc.1");
        assert!(is_preview("0.7.0-rc.1") && !is_preview("0.7.0") && !is_preview("0.7.0-"));
    }

    /// Every copy keeps the stable endpoint in tauri.conf.json; the preview feed is the same
    /// address with another path, so it moves with it.
    #[test]
    fn the_preview_feed_is_the_stable_endpoint_with_another_path() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let stable = conf["plugins"]["updater"]["endpoints"][0].as_str().unwrap();
        assert!(stable.contains("/latest.json?"), "{stable}");
        assert_eq!(PREVIEW_ENDPOINT, stable.replace("/latest.json?", "/preview.json?"));
    }
}
