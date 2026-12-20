// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

//! What the interface sees of `seqcore`: the requests it sends and the responses it gets,
//! with their JSON field names. The desktop shell passes typed requests (Tauri parses
//! them) to [`align`] and [`detect`]; the WebAssembly build passes strings to
//! [`align_json`] and [`detect_json`]. Both use these structs, so they can't drift apart.

pub mod annotate;
pub mod sanger;

pub use annotate::{detect, DetectRequest, DetectResponse};
pub use sanger::{align, AlignRequest, AlignResponse};

/// Fingerprint of the built-in parts catalog (see `DetectResponse::catalog_version`).
pub fn catalog_version() -> &'static str {
    seqcore::parts::catalog_version()
}

/// Aligns the reads of an [`AlignRequest`] given as JSON and returns the
/// [`AlignResponse`] as JSON, or `{"error": "…"}` for an invalid request.
pub fn align_json(request: &str) -> String {
    run(request, align)
}

/// Detects features for a [`DetectRequest`] given as JSON and returns the
/// [`DetectResponse`] as JSON, or `{"error": "…"}` when the request doesn't parse.
pub fn detect_json(request: &str) -> String {
    run(request, |req| Ok(detect(req)))
}

fn run<Req, Res>(request: &str, f: impl FnOnce(Req) -> Result<Res, String>) -> String
where
    Req: serde::de::DeserializeOwned,
    Res: serde::Serialize,
{
    // Reject oversized wire inputs before serde expands them into lists.
    if request.len() > 128 * 1024 * 1024 {
        return r#"{"error":"The request is too large to process (128 MiB maximum)."}"#.to_owned();
    }
    let result = serde_json::from_str(request)
        .map_err(|e| format!("Bad request: {e}"))
        .and_then(f)
        .and_then(|response| serde_json::to_string(&response).map_err(|e| e.to_string()));
    result.unwrap_or_else(|message| serde_json::json!({ "error": message }).to_string())
}
