//! 底部「短视频」栏目的原生桥接：Android 上转发到 ShortFeedPlugin.kt。
use serde_json::{json, Value};

#[cfg(target_os = "android")]
pub struct ShortFeedPlugin(pub tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
async fn call(plugin: tauri::State<'_, ShortFeedPlugin>, command: &str, args: Value) -> Result<Value, String> {
    plugin.0.run_mobile_plugin_async::<Value>(command, args).await.map_err(|e| e.to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_get_links(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "getLinks", json!({})).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_get_links() -> Result<Value, String> {
    Err("短视频原生链接配置仅支持 Android".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_save_links(config: String, plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "saveLinks", json!({ "config": config })).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_save_links(_config: String) -> Result<Value, String> {
    Err("短视频原生链接配置仅支持 Android".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_proxy(url: String, method: String, headers: String, plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "proxy", json!({ "url": url, "method": method, "headers": headers })).await
}

/// 桌面端短剧代理：Rust 侧直连拉取，绕开 WebView 的跨域限制；返回结构与 Android OkHttp 代理一致。
/// 源站（Cloudflare 等）会校验浏览器指纹：先补齐常见浏览器请求头走 reqwest，被挑战时再走系统 curl 通道兜底。
#[cfg(not(target_os = "android"))]
const MAX_BODY: usize = 4 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
const HOP_BY_HOP: [&str; 9] = [
    "host", "connection", "content-length", "transfer-encoding", "upgrade",
    "keep-alive", "proxy-authenticate", "proxy-authorization", "accept-encoding",
];
#[cfg(not(target_os = "android"))]
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[cfg(not(target_os = "android"))]
pub(crate) fn is_hop_header(lower: &str) -> bool {
    HOP_BY_HOP.contains(&lower)
}

#[cfg(not(target_os = "android"))]
fn url_origin(url: &str) -> String {
    match url.find("://") {
        Some(i) => {
            let rest = &url[i + 3..];
            let end = rest.find('/').unwrap_or(rest.len());
            format!("{}://{}", &url[..i], &rest[..end])
        }
        None => String::new(),
    }
}

/// 合并用户请求头与浏览器默认头：用户显式提供的键优先，缺失的用浏览器默认值补齐。
#[cfg(not(target_os = "android"))]
pub(crate) fn desktop_headers(parsed: &std::collections::HashMap<String, String>, url: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for (k, v) in parsed {
        let key = k.trim();
        let val = v.trim();
        if key.is_empty() || val.is_empty() { continue; }
        let lower = key.to_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) || seen.contains(&lower) { continue; }
        seen.push(lower);
        out.push((key.to_string(), val.to_string()));
    }
    let origin = url_origin(url);
    let defaults: Vec<(&str, String)> = vec![
        ("User-Agent", BROWSER_UA.to_string()),
        ("Accept", "application/json, text/plain, */*".to_string()),
        ("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8".to_string()),
        ("Referer", format!("{origin}/")),
        ("Sec-Fetch-Dest", "empty".to_string()),
        ("Sec-Fetch-Mode", "cors".to_string()),
        ("Sec-Fetch-Site", "same-origin".to_string()),
        ("sec-ch-ua", "\"Chromium\";v=\"131\", \"Google Chrome\";v=\"131\", \"Not_A Brand\";v=\"24\"".to_string()),
        ("sec-ch-ua-mobile", "?0".to_string()),
        ("sec-ch-ua-platform", "\"Windows\"".to_string()),
    ];
    for (k, v) in defaults {
        let lower = k.to_lowercase();
        if seen.contains(&lower) { continue; }
        seen.push(lower);
        out.push((k.to_string(), v));
    }
    out
}

#[cfg(not(target_os = "android"))]
fn looks_like_challenge(status: u16, body: &str) -> bool {
    if !matches!(status, 403 | 429 | 503 | 520) { return false; }
    let head: String = body.chars().take(3000).collect();
    head.contains("Just a moment")
        || head.contains("cf-chl")
        || head.contains("challenges.cloudflare.com")
        || head.contains("Attention Required")
        || head.contains("__cf_chl")
}

#[cfg(not(target_os = "android"))]
fn system_curl() -> std::process::Command {
    let sys = std::path::Path::new("C:\\Windows\\System32\\curl.exe");
    let mut cmd = if sys.exists() {
        std::process::Command::new(sys)
    } else {
        std::process::Command::new("curl.exe")
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不弹黑框
    }
    cmd
}

/// 系统 curl 通道（Windows 自带 curl 走 Schannel，TLS 指纹与 rustls 不同），兜底被人机校验拦截的请求。
#[cfg(not(target_os = "android"))]
fn curl_fetch(url: &str, method: &str, headers: &[(String, String)]) -> Option<Value> {
    use std::time::Instant;
    let started = Instant::now();
    let mut cmd = system_curl();
    cmd.arg("-sS").arg("-L").arg("--compressed").arg("--max-time").arg("30");
    cmd.arg("-X").arg(method.to_uppercase());
    for (k, v) in headers {
        let lower = k.to_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) || lower == "accept-encoding" { continue; }
        cmd.arg("-H").arg(format!("{k}: {v}"));
    }
    cmd.arg("-w").arg("\n__HUB_STATUS__%{http_code}|%{content_type}|%{url_effective}");
    cmd.arg(url);
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let marker = "__HUB_STATUS__";
    let (body, status, content_type, final_url) = match text.rfind(marker) {
        Some(pos) => {
            let body = text[..pos].trim_end_matches(['\r', '\n']).to_string();
            let meta = text[pos + marker.len()..].trim().to_string();
            let mut parts = meta.splitn(3, '|');
            let status: u16 = parts.next().unwrap_or("0").trim().parse().unwrap_or(0);
            let content_type = parts.next().unwrap_or("").to_string();
            let final_url = parts.next().unwrap_or(url).to_string();
            (body, status, content_type, final_url)
        }
        None => (text, 0, String::new(), url.to_string()),
    };
    if status == 0 { return None; }
    let truncated = body.chars().count() > MAX_BODY;
    let trimmed: String = if truncated { body.chars().take(MAX_BODY).collect() } else { body };
    Some(json!({
        "ok": (200..300).contains(&status),
        "status": status,
        "contentType": content_type,
        "body": trimmed,
        "finalUrl": final_url,
        "elapsedMs": started.elapsed().as_millis() as u64,
        "truncated": truncated,
        "channel": "curl",
    }))
}

#[cfg(not(target_os = "android"))]
async fn reqwest_fetch(url: &str, method: &str, headers: &[(String, String)]) -> Result<Value, String> {
    use std::time::{Duration, Instant};
    let started = Instant::now();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let verb = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut request = client.request(verb, url);
    for (k, v) in headers {
        request = request.header(k.as_str(), v.as_str());
    }
    match request.send().await {
        Ok(response) => {
            let status = response.status();
            let final_url = response.url().to_string();
            let content_type = response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let raw = response.bytes().await.unwrap_or_default();
            let truncated = raw.len() > MAX_BODY;
            let slice = if truncated { &raw[..MAX_BODY] } else { &raw[..] };
            let body = String::from_utf8_lossy(slice).into_owned();
            Ok(json!({
                "ok": status.is_success(),
                "status": status.as_u16(),
                "contentType": content_type,
                "body": body,
                "finalUrl": final_url,
                "elapsedMs": started.elapsed().as_millis() as u64,
                "truncated": truncated,
                "channel": "reqwest",
            }))
        }
        Err(err) => Ok(json!({
            "ok": false,
            "status": 0,
            "body": "",
            "error": err.to_string(),
            "elapsedMs": started.elapsed().as_millis() as u64,
            "channel": "reqwest",
        })),
    }
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_proxy(url: String, method: String, headers: String) -> Result<Value, String> {
    use std::collections::HashMap;
    let parsed: HashMap<String, String> = serde_json::from_str(&headers).unwrap_or_default();
    let merged = desktop_headers(&parsed, &url);
    let first = reqwest_fetch(&url, &method, &merged).await?;
    let status = first.get("status").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let body = first.get("body").and_then(|v| v.as_str()).unwrap_or("");
    if status == 0 || looks_like_challenge(status, body) {
        if let Some(fallback) = curl_fetch(&url, &method, &merged) {
            let fstatus = fallback.get("status").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
            let fbody = fallback.get("body").and_then(|v| v.as_str()).unwrap_or("");
            if fstatus > 0 && !looks_like_challenge(fstatus, fbody) {
                return Ok(fallback);
            }
        }
    }
    Ok(first)
}

#[cfg(not(target_os = "android"))]
pub(crate) fn sanitize_file_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if "\\/:*?\"<>|\r\n\t".contains(c) || (c as u32) < 0x20 { '_' } else { c })
        .collect();
    let mut name = cleaned.trim().trim_end_matches('.').to_string();
    if name.chars().count() > 60 { name = name.chars().take(60).collect(); }
    if name.is_empty() { name = "shortvideo".to_string(); }
    let lower = name.to_lowercase();
    if !lower.ends_with(".mp4") && !lower.ends_with(".m4v") && !lower.ends_with(".mov") {
        name.push_str(".mp4");
    }
    name
}

#[cfg(not(target_os = "android"))]
async fn fetch_playlist_text(
    client: &reqwest::Client, url: &str, parsed: &std::collections::HashMap<String, String>,
) -> Result<(String, String), String> {
    let merged = desktop_headers(parsed, url);
    let mut req = client.get(url);
    for (k, v) in &merged {
        let lower = k.to_lowercase();
        if is_hop_header(&lower) || lower == "accept-encoding" { continue; }
        req = req.header(k.as_str(), v.as_str());
    }
    let resp = req.send().await.map_err(|e| format!("获取播放列表失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("播放列表 HTTP {}", resp.status().as_u16()));
    }
    let final_url = resp.url().to_string();
    let text = resp.text().await.map_err(|e| format!("读取播放列表失败：{e}"))?;
    Ok((text, final_url))
}

#[cfg(not(target_os = "android"))]
pub(crate) fn resolve_segment_url(base: &str, raw: &str) -> String {
    reqwest::Url::parse(base)
        .ok()
        .and_then(|b| b.join(raw.trim()).ok())
        .map(|u| u.to_string())
        .unwrap_or_else(|| raw.trim().to_string())
}

/// 下载 HLS 流：解析 m3u8（自动选择最高码率变体），顺序拉取分片并拼接为单个 .ts 文件。
#[cfg(not(target_os = "android"))]
async fn hls_download(
    client: &reqwest::Client,
    start_url: &str,
    parsed: &std::collections::HashMap<String, String>,
    dest: &std::path::Path,
) -> Result<Value, String> {
    let mut url = start_url.to_string();
    let mut segments: Vec<String> = Vec::new();
    for _ in 0..4 {
        let (text, final_url) = fetch_playlist_text(client, &url, parsed).await?;
        if !text.trim_start().starts_with("#EXTM3U") {
            return Err("视频地址返回的不是 HLS 播放列表".into());
        }
        let mut variant: Option<String> = None;
        let mut expect_variant = false;
        let mut list: Vec<String> = Vec::new();
        for line in text.lines() {
            let t = line.trim();
            if t.is_empty() { continue; }
            if t.starts_with('#') {
                let upper = t.to_uppercase();
                if upper.starts_with("#EXT-X-STREAM-INF") { expect_variant = true; }
                if upper.starts_with("#EXT-X-KEY") && !upper.contains("METHOD=NONE") {
                    return Err("该视频为加密 HLS 流，暂不支持直接下载".into());
                }
                continue;
            }
            if expect_variant {
                variant = Some(resolve_segment_url(&final_url, t));
                expect_variant = false;
                continue;
            }
            list.push(resolve_segment_url(&final_url, t));
        }
        if let Some(next) = variant {
            url = next;
            continue;
        }
        segments = list;
        break;
    }
    if segments.is_empty() {
        return Err("播放列表中没有可下载的分片".into());
    }
    let cleanup = |dest: &std::path::Path| { let _ = std::fs::remove_file(dest); };
    let mut file = match std::fs::File::create(dest) {
        Ok(f) => f,
        Err(e) => return Err(format!("创建文件失败：{e}")),
    };
    let mut total: u64 = 0;
    for (i, seg) in segments.iter().enumerate() {
        let merged = desktop_headers(parsed, seg);
        let mut req = client.get(seg);
        for (k, v) in &merged {
            let lower = k.to_lowercase();
            if is_hop_header(&lower) || lower == "accept-encoding" { continue; }
            req = req.header(k.as_str(), v.as_str());
        }
        let mut resp = match req.send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => { drop(file); cleanup(dest); return Err(format!("第 {}/{} 个分片 HTTP {}", i + 1, segments.len(), r.status().as_u16())); }
            Err(e) => { drop(file); cleanup(dest); return Err(format!("第 {}/{} 个分片下载失败：{e}", i + 1, segments.len())); }
        };
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if let Err(e) = std::io::Write::write_all(&mut file, &chunk) {
                        drop(file); cleanup(dest); return Err(format!("写入文件失败：{e}"));
                    }
                    total += chunk.len() as u64;
                }
                Ok(None) => break,
                Err(e) => { drop(file); cleanup(dest); return Err(format!("第 {}/{} 个分片中断：{e}", i + 1, segments.len())); }
            }
        }
    }
    drop(file);
    if total == 0 {
        cleanup(dest);
        return Err("下载内容为空".into());
    }
    Ok(json!({ "ok": true, "path": dest.to_string_lossy(), "size": total, "segments": segments.len(), "format": "hls" }))
}

#[cfg(not(target_os = "android"))]
fn curl_download(url: &str, headers: &[(String, String)], dest: &std::path::Path) -> Result<Value, String> {
    let mut cmd = system_curl();
    cmd.arg("-sS").arg("-L").arg("--max-time").arg("900").arg("-o").arg(dest);
    for (k, v) in headers {
        let lower = k.to_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) || lower == "accept-encoding" { continue; }
        cmd.arg("-H").arg(format!("{k}: {v}"));
    }
    cmd.arg("-w").arg("%{http_code}");
    cmd.arg(url);
    let out = cmd.output().map_err(|e| format!("调用 curl 失败：{e}"))?;
    let code: u16 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0);
    if !(200..300).contains(&code) {
        let _ = std::fs::remove_file(dest);
        let msg = String::from_utf8_lossy(&out.stderr);
        let short: String = msg.trim().chars().take(160).collect();
        return Err(format!("HTTP {code} {short}"));
    }
    let size = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    if size == 0 {
        let _ = std::fs::remove_file(dest);
        return Err("下载内容为空".into());
    }
    Ok(json!({ "ok": true, "path": dest.to_string_lossy(), "size": size }))
}

/// 桌面端下载视频到系统「下载」文件夹：Rust 流式写盘（不受 WebView 跨域/内存限制），返回保存路径。
#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_download(
    app: tauri::AppHandle,
    url: String,
    filename: String,
    headers: String,
) -> Result<Value, String> {
    use std::collections::HashMap;
    use std::io::Write;
    use std::time::Duration;
    use tauri::Manager;

    if url.trim().is_empty() { return Err("视频地址为空".into()); }
    let parsed: HashMap<String, String> = serde_json::from_str(&headers).unwrap_or_default();
    let merged = desktop_headers(&parsed, &url);
    let dir = app.path().download_dir().ok()
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| std::path::PathBuf::from(p).join("Downloads")))
        .ok_or("无法定位系统下载目录")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
    let safe = sanitize_file_name(&filename);
    let stem = std::path::Path::new(&safe).file_stem().and_then(|s| s.to_str()).unwrap_or("shortvideo").to_string();
    let ext = std::path::Path::new(&safe).extension().and_then(|s| s.to_str()).unwrap_or("mp4").to_string();
    let mut path = dir.join(&safe);
    let mut n = 1;
    while path.exists() && n <= 999 {
        path = dir.join(format!("{stem}({n}).{ext}"));
        n += 1;
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(900))
        .connect_timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(8))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let mut req = client.get(&url);
    for (k, v) in &merged {
        let lower = k.to_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) || lower == "accept-encoding" { continue; }
        req = req.header(k.as_str(), v.as_str());
    }
    match req.send().await {
        Ok(response) if response.status().is_success() => {
            let content_type = response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_lowercase();
            let final_url = response.url().to_string();
            let path_ext = path.to_string_lossy().to_lowercase();
            let is_hls = content_type.contains("mpegurl")
                || final_url.split('?').next().unwrap_or("").to_lowercase().ends_with(".m3u8")
                || path_ext.contains(".m3u8");
            if is_hls {
                drop(response);
                let mut ts_path = path.with_extension("ts");
                let mut n = 1;
                while ts_path.exists() && n <= 999 {
                    ts_path = dir.join(format!("{stem}({n}).ts"));
                    n += 1;
                }
                return hls_download(&client, &final_url, &parsed, &ts_path).await;
            }
            let mut response = response;
            let mut file = std::fs::File::create(&path).map_err(|e| format!("创建文件失败：{e}"))?;
            let mut total: u64 = 0;
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        if let Err(e) = file.write_all(&chunk) {
                            drop(file);
                            let _ = std::fs::remove_file(&path);
                            return Err(format!("写入文件失败：{e}"));
                        }
                        total += chunk.len() as u64;
                    }
                    Ok(None) => break,
                    Err(e) => {
                        drop(file);
                        let _ = std::fs::remove_file(&path);
                        return Err(format!("下载中断：{e}"));
                    }
                }
            }
            drop(file);
            if total == 0 {
                let _ = std::fs::remove_file(&path);
                return Err("下载内容为空".into());
            }
            Ok(json!({ "ok": true, "path": path.to_string_lossy(), "size": total }))
        }
        Ok(response) => {
            let status = response.status().as_u16();
            drop(response);
            curl_download(&url, &merged, &path).map_err(|e| format!("下载失败（HTTP {status}）：{e}"))
        }
        Err(err) => curl_download(&url, &merged, &path).map_err(|e| format!("下载失败：{err}；{e}")),
    }
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_download(_url: String, _filename: String, _headers: String) -> Result<Value, String> {
    Err("Android 端请使用原生下载按钮".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_play(
    url: String, title: String, source: String, cover: String, bottom_inset: i32,
    index: i32, total: i32, plugin: tauri::State<'_, ShortFeedPlugin>,
) -> Result<Value, String> {
    call(plugin, "play", json!({
        "url": url, "title": title, "source": source, "cover": cover,
        "bottomInset": bottom_inset, "index": index, "total": total
    })).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_play(
    _url: String, _title: String, _source: String, _cover: String, _bottom_inset: i32,
    _index: i32, _total: i32,
) -> Result<Value, String> {
    Err("短视频原生播放器仅支持 Android".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_set_items(
    items: String, index: i32, bottom_inset: i32,
    plugin: tauri::State<'_, ShortFeedPlugin>,
) -> Result<Value, String> {
    call(plugin, "setItems", json!({
        "items": items, "index": index, "bottomInset": bottom_inset
    })).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_set_items(_items: String, _index: i32, _bottom_inset: i32) -> Result<Value, String> {
    Ok(Value::Null)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_open_favorites(
    bottom_inset: i32, shuffle: bool, plugin: tauri::State<'_, ShortFeedPlugin>,
) -> Result<Value, String> {
    call(plugin, "openFavorites", json!({ "bottomInset": bottom_inset, "shuffle": shuffle })).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_open_favorites(_bottom_inset: i32, _shuffle: bool) -> Result<Value, String> {
    Ok(Value::Null)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_get_favorites(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "getFavorites", json!({})).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_get_favorites() -> Result<Value, String> {
    Ok(json!([]))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_stop(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "stop", json!({})).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_stop() -> Result<Value, String> {
    Ok(Value::Null)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_toggle_mute(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "toggleMuteCommand", json!({})).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_toggle_mute() -> Result<Value, String> {
    Ok(json!({ "muted": true }))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_set_interactions(
    liked: bool, favorited: bool, plugin: tauri::State<'_, ShortFeedPlugin>,
) -> Result<Value, String> {
    call(plugin, "setInteractions", json!({ "liked": liked, "favorited": favorited })).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_set_interactions(_liked: bool, _favorited: bool) -> Result<Value, String> {
    Ok(Value::Null)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_progress(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "progress", json!({})).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_progress() -> Result<Value, String> {
    Ok(json!({ "current": 0, "duration": 0, "playing": false }))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_export_config(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "exportConfig", json!({})).await
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_take_events(plugin: tauri::State<'_, ShortFeedPlugin>) -> Result<Value, String> {
    call(plugin, "takeEvents", json!({})).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_take_events() -> Result<Value, String> {
    Ok(json!({ "events": [] }))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_export_config() -> Result<Value, String> {
    Err("导出配置仅支持 Android".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn shortfeed_refresh(
    bottom_inset: Option<i32>,
    plugin: tauri::State<'_, ShortFeedPlugin>,
) -> Result<Value, String> {
    call(plugin, "refresh", json!({ "bottomInset": bottom_inset.unwrap_or(0) })).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn shortfeed_refresh(_bottom_inset: Option<i32>) -> Result<Value, String> {
    Ok(json!({}))
}
