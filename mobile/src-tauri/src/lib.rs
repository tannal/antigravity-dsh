use tauri::{webview::WebviewWindowBuilder, WebviewUrl};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Select a fresh loopback port each launch; no Relay credentials are served here.
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("loopback port");
    let port = listener.local_addr().expect("loopback address").port();
    drop(listener);
    tauri::Builder::default()
        .plugin(tauri_plugin_localhost::Builder::new(port).host("127.0.0.1").build())
        .setup(move |app| {
            let url = format!("http://127.0.0.1:{port}/").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Antigravity DSH").build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
