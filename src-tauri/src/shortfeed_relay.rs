//! 桌面端视频本地中继：把远端视频/播放列表经 Rust reqwest 通道转发到 127.0.0.1，
//! 让 WebView 的 `<video>` / hls.js 能稳定播放（绕过内核对来源站 TLS/Referer/CORS 的拦截），
//! 并支持 Range 透传与 HLS(m3u8) 播放列表重写。
#![cfg(not(target_os = "android"))]

use axum::{
    body::Body,
    extract::Query,
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
    routing::get,
    Router,
};
use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

static RELAY_BASE: OnceLock<String> = OnceLock::new();

#[derive(Deserialize)]
struct RelayQuery {
    u: String,
    #[serde(default)]
    h: String,
}

fn pct(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn relay_url(base: &str, target: &str, headers_json: &str) -> String {
    format!("{base}/relay?u={}&h={}", pct(target), pct(headers_json))
}

fn error_response(msg: String) -> Response {
    let mut res = Response::new(Body::from(msg));
    *res.status_mut() = StatusCode::BAD_GATEWAY;
    res.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    res
}

/// 把 m3u8 里的相对/绝对地址全部改写为经本地中继的地址；URI="..." 属性同样处理。
fn rewrite_playlist(text: &str, base_url: &str, base: &str, headers_json: &str) -> String {
    let parsed_base = reqwest::Url::parse(base_url).ok();
    let fix = |raw: &str| -> String {
        let resolved = parsed_base
            .as_ref()
            .and_then(|b| b.join(raw.trim()).ok())
            .map(|u| u.to_string())
            .unwrap_or_else(|| raw.trim().to_string());
        relay_url(base, &resolved, headers_json)
    };
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            out.push(String::new());
            continue;
        }
        if t.starts_with('#') {
            let mut res = String::new();
            let mut rest = line;
            while let Some(i) = rest.find("URI=\"") {
                res.push_str(&rest[..i + 5]);
                let after = &rest[i + 5..];
                if let Some(j) = after.find('"') {
                    res.push_str(&fix(&after[..j]));
                    res.push('"');
                    rest = &after[j + 1..];
                } else {
                    res.push_str(after);
                    rest = "";
                    break;
                }
            }
            res.push_str(rest);
            out.push(res);
        } else {
            out.push(fix(t));
        }
    }
    out.join("\n")
}

async fn relay(Query(q): Query<RelayQuery>, method: Method, headers: HeaderMap) -> Response {
    if q.u.trim().is_empty() {
        return error_response("缺少视频地址".into());
    }
    let parsed: HashMap<String, String> = serde_json::from_str(&q.h).unwrap_or_default();
    let merged = crate::shortfeed::desktop_headers(&parsed, &q.u);
    let head_only = method == Method::HEAD;

    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .redirect(reqwest::redirect::Policy::limited(8))
        .build()
    {
        Ok(c) => c,
        Err(e) => return error_response(format!("创建 HTTP 客户端失败：{e}")),
    };
    let mut req = if head_only { client.head(&q.u) } else { client.get(&q.u) };
    for (k, v) in &merged {
        let lower = k.to_lowercase();
        if crate::shortfeed::is_hop_header(&lower) || lower == "accept-encoding" {
            continue;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header("Range", range);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => return error_response(format!("请求视频地址失败：{e}")),
    };

    let status = resp.status();
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let lower_ct = content_type.to_lowercase();
    let url_path_lower = final_url.split('?').next().unwrap_or("").to_lowercase();
    let looks_hls = lower_ct.contains("mpegurl")
        || url_path_lower.ends_with(".m3u8")
        || q.u.split('?').next().unwrap_or("").to_lowercase().ends_with(".m3u8");

    if looks_hls && !head_only {
        match resp.text().await {
            Ok(text) => {
                let base = RELAY_BASE.get().cloned().unwrap_or_default();
                if text.trim_start().starts_with("#EXTM3U") {
                    let rewritten = rewrite_playlist(&text, &final_url, &base, &q.h);
                    let mut res = Response::new(Body::from(rewritten));
                    *res.status_mut() = status;
                    res.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/vnd.apple.mpegurl"),
                    );
                    res.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
                    return res;
                }
                let mut res = Response::new(Body::from(text));
                *res.status_mut() = status;
                if let Ok(v) = HeaderValue::from_str(if content_type.is_empty() { "application/octet-stream" } else { &content_type }) {
                    res.headers_mut().insert(header::CONTENT_TYPE, v);
                }
                res.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
                return res;
            }
            Err(e) => return error_response(format!("读取播放列表失败：{e}")),
        }
    }

    let mut builder = Response::builder().status(status);
    for (name, val) in resp.headers().iter() {
        let n = name.as_str().to_lowercase();
        if matches!(n.as_str(), "content-type" | "content-length" | "content-range" | "accept-ranges" | "last-modified" | "etag") {
            builder = builder.header(n.as_str(), val.as_bytes());
        }
    }
    builder = builder
        .header("access-control-allow-origin", "*")
        .header("access-control-expose-headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type");
    if head_only {
        return builder.body(Body::empty()).unwrap_or_else(|_| error_response("构建响应失败".into()));
    }
    let stream = resp
        .bytes_stream()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e));
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| error_response("构建响应失败".into()))
}

async fn preflight() -> impl axum::response::IntoResponse {
    (
        StatusCode::NO_CONTENT,
        [
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", "GET,HEAD,OPTIONS"),
            ("access-control-allow-headers", "Range, If-Range"),
        ],
    )
}

/// 启动本地视频中继（只监听 127.0.0.1 随机端口），返回形如 `http://127.0.0.1:PORT` 的基址。
#[tauri::command]
pub async fn shortfeed_relay_base() -> Result<String, String> {
    if let Some(base) = RELAY_BASE.get() {
        return Ok(base.clone());
    }
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|e| format!("启动本地视频中继失败：{e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let base = format!("http://127.0.0.1:{port}");
    let _ = RELAY_BASE.set(base.clone());
    let router = Router::new()
        .route("/relay", get(relay).head(relay).options(preflight))
        .route("/ping", get(|| async { "ok" }));
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok(base)
}

/// 桌面端探测视频地址是否可达（只取前 2KB），用于播放失败时向用户展示诊断信息。
#[tauri::command]
pub async fn shortfeed_probe_media(url: String, headers: String) -> Result<Value, String> {
    let started = Instant::now();
    let parsed: HashMap<String, String> = serde_json::from_str(&headers).unwrap_or_default();
    let merged = crate::shortfeed::desktop_headers(&parsed, &url);
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let mut req = client.get(&url).header("Range", "bytes=0-2047");
    for (k, v) in &merged {
        let lower = k.to_lowercase();
        if crate::shortfeed::is_hop_header(&lower) || lower == "accept-encoding" {
            continue;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let get = |name: &str| -> String {
                resp.headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string()
            };
            Ok(json!({
                "ok": (200..300).contains(&status),
                "status": status,
                "contentType": get("content-type"),
                "contentRange": get("content-range"),
                "contentLength": get("content-length"),
                "finalUrl": resp.url().to_string(),
                "elapsedMs": started.elapsed().as_millis() as u64,
            }))
        }
        Err(e) => Ok(json!({
            "ok": false,
            "status": 0,
            "error": e.to_string(),
            "finalUrl": url,
            "elapsedMs": started.elapsed().as_millis() as u64,
        })),
    }
}
