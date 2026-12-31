mod commands;
mod downloads;
mod hongju;
#[cfg(not(target_os = "android"))]
mod mp4remux;
mod logging;
#[cfg(target_os = "macos")]
mod macos_titlebar;
mod network_policy;
mod plugins;
mod shortfeed;
#[cfg(not(target_os = "android"))]
mod shortfeed_relay;
#[cfg(target_os = "android")]
mod shortfeed_relay {
    use serde_json::{json, Value};
    #[tauri::command]
    pub async fn shortfeed_relay_base() -> Result<String, String> { Err("本地视频中继仅支持桌面端".into()) }
    #[tauri::command]
    pub async fn shortfeed_probe_media(_url: String, _headers: String) -> Result<Value, String> {
        Ok(json!({ "ok": false, "status": 0, "error": "仅桌面端支持" }))
    }
}
#[cfg(desktop)]
mod window_state;
#[cfg(target_os = "windows")]
mod windows_login;
#[cfg(target_os = "android")]
mod android_login;
#[cfg(target_os = "android")]
mod android_documents;
use tauri::Manager;

/// WebKitGTK 的 MSE 在 seek 之后会把数据交给 libav 的 H.264 解码器，后者报
/// “Failed to send data for decoding”，整个 MediaSource 随即失效。改用 OpenH264
/// 解码可以绕开这个缺陷。GStreamer 按顺序应用排名，用户配置放在最后生效。
#[cfg(target_os = "linux")]
fn prefer_openh264() {
    const RANK: &str = "vah264dec:280,vaapih264dec:280,openh264dec:260";
    let value = match std::env::var("GST_PLUGIN_FEATURE_RANK") {
        Ok(existing) if !existing.trim().is_empty() => format!("{RANK},{existing}"),
        _ => RANK.to_string(),
    };
    std::env::set_var("GST_PLUGIN_FEATURE_RANK", value);
}

#[cfg(not(target_os = "linux"))]
fn prefer_openh264() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    prefer_openh264();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("web-login")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "LoginWebViewPlugin")?;
            app.manage(android_login::AndroidLogin(handle));
            Ok(())
        }).build());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("plugin-documents")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "PluginDocumentsPlugin")?;
            app.manage(android_documents::AndroidDocuments(handle));
            Ok(())
        }).build());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("hongju")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "HongjuPlugin")?;
            app.manage(hongju::HongjuAndroid(handle));
            Ok(())
        }).build());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry, ()>::new("shortfeed")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghub.player", "ShortFeedPlugin")?;
            app.manage(shortfeed::ShortFeedPlugin(handle));
            Ok(())
        }).build());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("orientation")
                .setup(|app, api| {
                    #[cfg(target_os = "android")]
                    {
                        let handle = api.register_android_plugin("com.hghub.player", "OrientationPlugin")?;
                        app.manage(commands::OrientationPlugin(handle));
                    }
                    #[cfg(not(target_os = "android"))]
                    let _ = (app, api);
                    Ok(())
                })
                .build(),
        )
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            network_policy::bind_security(&dir);
            hghub_hpp::proxy::bind(&dir);
            app.manage(plugins::PluginHost::new(dir.join("hpp")));
            #[cfg(not(target_os = "android"))]
            app.manage(downloads::DownloadManager::default());
            #[cfg(not(target_os = "android"))]
            app.manage(hongju::start_desktop(app.handle()));
            // The WebView registers its playback capabilities before the first
            // plugin command; eager initialization would expose an incorrect env.
            #[cfg(target_os = "macos")]
            macos_titlebar::create_main_window(app)?;
            #[cfg(desktop)]
            window_state::restore(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            window_state::on_event(window, event);
            #[cfg(mobile)]
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            plugins::hpp_manage,
            plugins::pick_plugin_files,
            plugins::pick_plugin_directory,
            commands::app_boot,
            commands::security_set,
            commands::set_orientation,
            commands::set_immersive,
            commands::set_system_bar_color,
            commands::debug_log,
            commands::open_url,
            commands::open_external_media,
            shortfeed::shortfeed_get_links,
            shortfeed::shortfeed_save_links,
            shortfeed::shortfeed_proxy,
            shortfeed::shortfeed_download,
            downloads::download_default_dir,
            downloads::download_pick_dir,
            downloads::download_start,
            downloads::download_tasks,
            downloads::download_pause,
            downloads::download_resume,
            downloads::download_cancel,
            downloads::download_remove,
            downloads::download_clear_done,
            downloads::download_reveal,
            shortfeed_relay::shortfeed_relay_base,
            shortfeed_relay::shortfeed_probe_media,
            shortfeed::shortfeed_play,
            shortfeed::shortfeed_stop,
            shortfeed::shortfeed_toggle_mute,
            shortfeed::shortfeed_set_interactions,
            shortfeed::shortfeed_progress,
            shortfeed::shortfeed_export_config,
            shortfeed::shortfeed_take_events,
            shortfeed::shortfeed_set_items,
            shortfeed::shortfeed_refresh,
            shortfeed::shortfeed_open_favorites,
            shortfeed::shortfeed_get_favorites,
            hongju::hongju_api,
            hongju::hongju_video_base
        ])
        .build(tauri::generate_context!())
        .expect("error while building HGhub")
        .run(|app, event| {
            #[cfg(desktop)]
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                window_state::save(app);
                hongju::stop_desktop(app);
            }
            #[cfg(desktop)]
            if matches!(event, tauri::RunEvent::Exit) { hongju::stop_desktop(app); }
            #[cfg(mobile)]
            let _ = (app, event);
        });
}
