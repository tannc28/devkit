//! Test-only hooks (cargo feature `e2e`): hand an in-page script to the UI, snapshot the
//! webview to PNG, log and exit. Never compiled into release packages.
use crate::error::{AppError, AppResult};
use tauri::Manager;

#[tauri::command]
pub fn e2e_script() -> Option<String> {
    let body = std::env::var("DEVKIT_E2E_SCRIPT").ok().and_then(|p| std::fs::read_to_string(p).ok())?;
    let var = |k: &str| serde_json::to_string(&std::env::var(k).unwrap_or_default()).unwrap_or_default();
    Some(format!("const E2E_OUT = {};\nconst E2E_TMP = {};\n{body}", var("DEVKIT_E2E_OUT"), var("DEVKIT_E2E_TMP")))
}

#[tauri::command]
pub fn e2e_log(msg: String) {
    println!("[e2e] {msg}");
}

#[tauri::command]
pub fn e2e_exit(app: tauri::AppHandle, code: i32) {
    app.exit(code);
}

/// Renders the visible webview into a PNG using WebKitGTK's own snapshot API (works on Wayland).
#[tauri::command]
pub async fn e2e_snapshot(app: tauri::AppHandle, path: String) -> AppResult<()> {
    let wv = app.get_webview_window("main").ok_or_else(|| AppError::msg("no main window"))?;
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    wv.with_webview(move |pw| {
        use webkit2gtk::WebViewExt;
        let view = pw.inner();
        view.snapshot(webkit2gtk::SnapshotRegion::Visible, webkit2gtk::SnapshotOptions::NONE, None::<&webkit2gtk::gio::Cancellable>, move |res| {
            let out = res.map_err(|e| e.to_string()).and_then(|surface| {
                let mut f = std::fs::File::create(&path).map_err(|e| e.to_string())?;
                let img = cairo::ImageSurface::try_from(surface).map_err(|_| "snapshot is not an image surface".to_string())?;
                img.write_to_png(&mut f).map_err(|e| e.to_string())
            });
            let _ = tx.send(out);
        });
    })?;
    rx.await.map_err(|e| AppError::msg(e.to_string()))?.map_err(AppError::msg)
}

