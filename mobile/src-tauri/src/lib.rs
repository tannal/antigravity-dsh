use tauri::{webview::WebviewWindowBuilder, WebviewUrl};

/// A stable loopback port keeps the WebView origin stable. Web storage
/// (`localStorage`), service-worker registrations and the HTTP cache are scoped
/// to scheme + host + port, so the previous `port = 0` made every launch a brand
/// new origin: the saved Relay address/token disappeared and the service worker
/// had to be installed again.
const LOOPBACK_PORT: u16 = 38217;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_localhost::Builder::new(LOOPBACK_PORT)
                .host("127.0.0.1")
                .build(),
        )
        .setup(move |app| {
            let url = format!("http://127.0.0.1:{LOOPBACK_PORT}/").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Antigravity DSH")
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
