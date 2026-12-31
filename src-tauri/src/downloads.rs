//! 桌面端下载管理器：支持进度查询、暂停/继续（断点续传）、取消、自选保存目录。
//! Android 端由原生覆盖层负责下载，这里只提供报错占位命令。
#![cfg_attr(target_os = "android", allow(dead_code, unused_variables))]

use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub id: String,
    pub title: String,
    pub filename: String,
    pub dir: String,
    pub path: String,
    /// downloading | paused | done | error
    pub state: String,
    pub received: u64,
    /// 0 表示服务端未给出总长度（未知）
    pub total: u64,
    pub segments_done: u64,
    pub segments_total: u64,
    pub format: String,
    pub error: String,
    /// 完成后的附加说明（例如回退为 .ts 保存时的原因）
    pub note: String,
}

#[cfg(not(target_os = "android"))]
mod desktop {
    use super::*;
    use std::collections::HashMap;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    struct TaskInner {
        view: TaskView,
        handle: Option<tauri::async_runtime::JoinHandle<()>>,
        /// HLS 已完整落盘的字节数（暂停/续传时把被截断的半片裁掉）
        safe_len: u64,
    }

    pub struct Task {
        inner: Mutex<TaskInner>,
        url: String,
        headers: String,
        created: u64,
    }

    impl Task {
        fn update(&self, f: impl FnOnce(&mut TaskView)) {
            let mut g = self.inner.lock().unwrap();
            f(&mut g.view);
        }
        fn snapshot(&self) -> TaskView {
            self.inner.lock().unwrap().view.clone()
        }
        fn state(&self) -> String {
            self.inner.lock().unwrap().view.state.clone()
        }
        fn set_safe_len(&self, n: u64) {
            self.inner.lock().unwrap().safe_len = n;
        }
        fn get_safe_len(&self) -> u64 {
            self.inner.lock().unwrap().safe_len
        }
    }

    #[derive(Default)]
    pub struct DownloadManager {
        tasks: Mutex<HashMap<String, Arc<Task>>>,
    }

    impl DownloadManager {
        fn seq() -> u64 {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            SEQ.fetch_add(1, Ordering::SeqCst) + 1
        }
        fn new_id() -> String {
            let ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            format!("dl-{ms}-{}", Self::seq())
        }
    }

    fn unique_path(dir: &Path, safe: &str, ext_override: Option<&str>) -> PathBuf {
        let stem = Path::new(safe).file_stem().and_then(|s| s.to_str()).unwrap_or("shortvideo").to_string();
        let ext = ext_override
            .map(|s| s.to_string())
            .unwrap_or_else(|| Path::new(safe).extension().and_then(|s| s.to_str()).unwrap_or("mp4").to_string());
        let mut path = dir.join(format!("{stem}.{ext}"));
        let mut n = 1;
        while path.exists() && n <= 999 {
            path = dir.join(format!("{stem}({n}).{ext}"));
            n += 1;
        }
        path
    }

    fn build_client() -> Result<reqwest::Client, String> {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(6 * 3600))
            .redirect(reqwest::redirect::Policy::limited(8))
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .build()
            .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
    }

    fn download_headers(parsed: &HashMap<String, String>, url: &str) -> Vec<(String, String)> {
        let mut merged = crate::shortfeed::desktop_headers(parsed, url);
        let has_accept = parsed.keys().any(|k| k.eq_ignore_ascii_case("accept"));
        let mut out: Vec<(String, String)> = Vec::new();
        for (k, v) in merged.drain(..) {
            let lower = k.to_lowercase();
            if crate::shortfeed::is_hop_header(&lower) || lower == "accept-encoding" { continue; }
            if lower == "accept" && !has_accept {
                out.push((k, "*/*".to_string()));
            } else {
                out.push((k, v));
            }
        }
        out.push(("Accept-Encoding".to_string(), "identity".to_string()));
        out
    }

    fn apply_headers(mut req: reqwest::RequestBuilder, headers: &[(String, String)]) -> reqwest::RequestBuilder {
        for (k, v) in headers {
            let lower = k.to_lowercase();
            if crate::shortfeed::is_hop_header(&lower) || lower == "accept-encoding" { continue; }
            req = req.header(k.as_str(), v.as_str());
        }
        req
    }

    fn is_hls_url(url: &str) -> bool {
        url.split('?').next().unwrap_or("").to_lowercase().ends_with(".m3u8")
    }

    /// HLS 工作文件（下载中的原始分片流；完成后转为 .mp4，删除工作文件）
    fn part_path(final_path: &Path) -> PathBuf {
        final_path.with_extension("hgpart")
    }

    fn is_fmp4_segment(u: &str) -> bool {
        let p = u.split('?').next().unwrap_or("").to_lowercase();
        p.ends_with(".m4s") || p.ends_with(".mp4") || p.ends_with(".m4a") || p.ends_with(".m4v") || p.ends_with(".cmfv")
    }

    /// 加密分片的密钥信息（AES-128-CBC）
    #[derive(Clone)]
    struct SegKey {
        uri: String,
        iv: [u8; 16],
    }

    struct Playlist {
        segments: Vec<String>,
        /// #EXT-X-MAP 的 init 分片（fMP4 HLS）
        map: Option<String>,
        /// 与 segments 一一对应的分片密钥（None 表示该分片未加密）
        keys: Vec<Option<SegKey>>,
    }

    /// 取 #EXT-X-KEY 等标签中的属性值（支持带引号与不带引号两种写法）
    fn parse_attr(line: &str, name: &str) -> Option<String> {
        let up = line.to_uppercase();
        let needle = format!("{}=", name.to_uppercase());
        let bytes = line.as_bytes();
        let mut from = 0usize;
        while let Some(pos) = up[from..].find(&needle) {
            let abs = from + pos;
            let boundary_ok = abs == 0 || matches!(bytes[abs - 1], b':' | b',' | b' ' | b'\t');
            if boundary_ok {
                let vstart = abs + needle.len();
                let rest = &line[vstart..];
                if let Some(stripped) = rest.strip_prefix('"') {
                    let end = stripped.find('"')?;
                    return Some(stripped[..end].to_string());
                }
                let end = rest.find(',').unwrap_or(rest.len());
                return Some(rest[..end].trim().to_string());
            }
            from = abs + needle.len();
        }
        None
    }

    fn parse_hex16(s: &str) -> Option<[u8; 16]> {
        let mut t = s.trim().to_string();
        if let Some(rest) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
            t = rest.to_string();
        }
        if t.len() < 32 { t = format!("{:0>32}", t); }
        if t.len() != 32 { return None; }
        let mut out = [0u8; 16];
        for i in 0..16 {
            out[i] = u8::from_str_radix(&t[i * 2..i * 2 + 2], 16).ok()?;
        }
        Some(out)
    }

    /// AES-128-CBC + PKCS7 解密（HLS 标准加密方式）
    fn decrypt_aes128(data: &[u8], key: &[u8], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
        use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
        type Dec = cbc::Decryptor<aes::Aes128>;
        if key.len() < 16 { return Err(format!("密钥长度异常（{} 字节）", key.len())); }
        if data.is_empty() || data.len() % 16 != 0 {
            return Err(format!("密文长度非法（{} 字节）", data.len()));
        }
        let dec = Dec::new_from_slices(&key[..16], iv).map_err(|e| format!("初始化解密器失败：{e}"))?;
        dec.decrypt_padded_vec_mut::<Pkcs7>(data).map_err(|_| "填充校验未通过".to_string())
    }

    fn parse_map_uri(line: &str) -> Option<String> {
        let upper = line.to_uppercase();
        let idx = upper.find("URI=\"")?;
        let rest = &line[idx + 5..];
        let end = rest.find('"')?;
        let u = &rest[..end];
        if u.is_empty() { None } else { Some(u.to_string()) }
    }

    /// 解析 HLS 播放列表并返回全部分片地址（多码率时选第一个变体，与 shortfeed::hls_download 一致）。
    async fn hls_segments(
        client: &reqwest::Client,
        start_url: &str,
        parsed: &HashMap<String, String>,
    ) -> Result<Playlist, String> {
        let mut url = start_url.to_string();
        for _ in 0..4 {
            let headers = download_headers(parsed, &url);
            let req = apply_headers(client.get(&url), &headers);
            let resp = req.send().await.map_err(|e| format!("获取播放列表失败：{e}"))?;
            if !resp.status().is_success() {
                return Err(format!("播放列表 HTTP {}", resp.status().as_u16()));
            }
            let final_url = resp.url().to_string();
            let text = resp.text().await.map_err(|e| format!("读取播放列表失败：{e}"))?;
            if !text.trim_start().starts_with("#EXTM3U") {
                return Err("视频地址返回的不是 HLS 播放列表".into());
            }
            let mut variant: Option<String> = None;
            let mut expect_variant = false;
            let mut list: Vec<String> = Vec::new();
            let mut keys: Vec<Option<SegKey>> = Vec::new();
            let mut map: Option<String> = None;
            let mut media_seq: u64 = 0;
            // 当前生效的密钥：(uri, 显式 IV)；None 表示未加密
            let mut cur_key: Option<(String, Option<[u8; 16]>)> = None;
            for line in text.lines() {
                let t = line.trim();
                if t.is_empty() { continue; }
                if t.starts_with('#') {
                    let upper = t.to_uppercase();
                    if upper.starts_with("#EXT-X-STREAM-INF") { expect_variant = true; }
                    if upper.starts_with("#EXT-X-MEDIA-SEQUENCE:") {
                        if let Some(n) = t[22..].trim().split(',').next().and_then(|v| v.parse::<u64>().ok()) {
                            media_seq = n;
                        }
                    }
                    if upper.starts_with("#EXT-X-KEY") {
                        let method = parse_attr(t, "METHOD").unwrap_or_default().to_uppercase();
                        if method == "NONE" || method.is_empty() {
                            cur_key = None;
                        } else if method == "AES-128" {
                            let uri = parse_attr(t, "URI").ok_or_else(|| "加密播放列表缺少密钥地址".to_string())?;
                            let iv = parse_attr(t, "IV").and_then(|v| parse_hex16(&v));
                            cur_key = Some((crate::shortfeed::resolve_segment_url(&final_url, &uri), iv));
                        } else {
                            return Err(format!("该视频为 {method} 加密的 HLS 流，暂不支持下载"));
                        }
                    }
                    if upper.starts_with("#EXT-X-MAP") && map.is_none() {
                        if let Some(u) = parse_map_uri(t) {
                            map = Some(crate::shortfeed::resolve_segment_url(&final_url, &u));
                        }
                    }
                    continue;
                }
                if expect_variant {
                    variant = Some(crate::shortfeed::resolve_segment_url(&final_url, t));
                    expect_variant = false;
                    continue;
                }
                if let Some((kuri, kiv)) = &cur_key {
                    let iv = match kiv {
                        Some(v) => *v,
                        None => {
                            // 未显式给出 IV 时，使用分片的媒体序号作为 128 位大端整数
                            let seq = media_seq + list.len() as u64;
                            let mut buf = [0u8; 16];
                            buf[8..].copy_from_slice(&seq.to_be_bytes());
                            buf
                        }
                    };
                    keys.push(Some(SegKey { uri: kuri.clone(), iv }));
                } else {
                    keys.push(None);
                }
                list.push(crate::shortfeed::resolve_segment_url(&final_url, t));
            }
            if let Some(next) = variant {
                url = next;
                continue;
            }
            if list.is_empty() { return Err("播放列表中没有可下载的分片".into()); }
            return Ok(Playlist { segments: list, map, keys });
        }
        Err("播放列表嵌套层级过深".into())
    }

    enum Outcome {
        Done { size: u64, segments: u64 },
        Failed(String),
    }

    async fn run_download(
        task: &Arc<Task>,
        url: &str,
        parsed: &HashMap<String, String>,
        dir: &Path,
        path: &mut PathBuf,
        resumed: bool,
    ) -> Outcome {
        let client = match build_client() {
            Ok(c) => c,
            Err(e) => return Outcome::Failed(e),
        };

        // 已落盘字节数（续传起点）
        let existing = if resumed { std::fs::metadata(&*path).map(|m| m.len()).unwrap_or(0) } else { 0 };
        let prev_format = task.snapshot().format;
        let hls_resume = resumed && prev_format.starts_with("hls");

        let mut headers = download_headers(parsed, url);
        if existing > 0 && !hls_resume {
            headers.push(("Range".to_string(), format!("bytes={existing}-")));
        }
        let req = apply_headers(client.get(url), &headers);
        let response = match req.send().await {
            Ok(r) => r,
            Err(e) => return Outcome::Failed(format!("请求失败：{e}")),
        };
        let status = response.status();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        let final_url = response.url().to_string();
        let path_is_m3u8 = is_hls_url(&final_url) || is_hls_url(url);

        if !status.is_success() {
            return Outcome::Failed(format!("HTTP {}", status.as_u16()));
        }

        if hls_resume || (content_type.contains("mpegurl") && !content_type.contains("video/")) || path_is_m3u8 {
            // ---- HLS：分片先拼进工作文件，完成后转封装为 .mp4 ----
            drop(response);
            let pl = match hls_segments(&client, &final_url, parsed).await {
                Ok(s) => s,
                Err(e) => return Outcome::Failed(e),
            };
            let is_fmp4 = pl.map.is_some() || pl.segments.iter().any(|u| is_fmp4_segment(u));
            let encrypted = pl.keys.iter().any(|k| k.is_some());
            let mut segs: Vec<String> = Vec::new();
            let mut seg_keys: Vec<Option<SegKey>> = Vec::new();
            if let Some(m) = &pl.map {
                segs.push(m.clone());
                seg_keys.push(None);
            }
            segs.extend(pl.segments);
            seg_keys.extend(pl.keys);
            let total_segs = segs.len() as u64;
            let work = part_path(&*path);
            task.update(|v| {
                v.format = if is_fmp4 { "hls-fmp4".to_string() } else { "hls-ts".to_string() };
                v.total = 0;
                v.segments_total = total_segs;
                if encrypted {
                    v.note = "AES-128 加密流，下载后自动解密".to_string();
                }
            });
            let mut done_segs = if hls_resume { task.snapshot().segments_done.min(total_segs) } else { 0 };
            let mut file = match std::fs::OpenOptions::new().create(true).append(true).open(&work) {
                Ok(f) => f,
                Err(e) => return Outcome::Failed(format!("创建临时文件失败：{e}")),
            };
            let mut total_bytes = if hls_resume { std::fs::metadata(&work).map(|m| m.len()).unwrap_or(0) } else { 0 };
            if hls_resume {
                // 丢弃上次暂停/中断时写了一半的分片数据，从完整分片边界继续
                let safe = task.get_safe_len();
                if total_bytes > safe {
                    let _ = file.set_len(safe);
                    total_bytes = safe;
                }
            } else {
                let _ = file.set_len(0);
                total_bytes = 0;
                task.update(|v| v.segments_done = 0);
            }
            task.set_safe_len(total_bytes);
            task.update(|v| v.received = total_bytes);
            let mut key_cache: HashMap<String, Vec<u8>> = HashMap::new();
            for i in (done_segs as usize)..segs.len() {
                let seg_headers = download_headers(parsed, &segs[i]);
                let req = apply_headers(client.get(&segs[i]), &seg_headers);
                let mut resp = match req.send().await {
                    Ok(r) if r.status().is_success() => r,
                    Ok(r) => return Outcome::Failed(format!("第 {}/{} 个分片 HTTP {}", i + 1, segs.len(), r.status().as_u16())),
                    Err(e) => return Outcome::Failed(format!("第 {}/{} 个分片下载失败：{e}", i + 1, segs.len())),
                };
                let seg_key = seg_keys.get(i).and_then(|k| k.as_ref());
                if let Some(sk) = seg_key {
                    // 加密分片：整段读入内存 → 取密钥 → AES-128-CBC 解密 → 写入工作文件
                    let mut cipher_buf: Vec<u8> = Vec::new();
                    loop {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => {
                                cipher_buf.extend_from_slice(&chunk);
                                task.update(|v| v.received = total_bytes + cipher_buf.len() as u64);
                            }
                            Ok(None) => break,
                            Err(e) => return Outcome::Failed(format!("第 {}/{} 个分片中断：{e}", i + 1, segs.len())),
                        }
                    }
                    let key_bytes = match key_cache.get(&sk.uri) {
                        Some(k) => k.clone(),
                        None => {
                            let kh = download_headers(parsed, &sk.uri);
                            let kreq = apply_headers(client.get(&sk.uri), &kh);
                            let kresp = match kreq.send().await {
                                Ok(r) if r.status().is_success() => r,
                                Ok(r) => return Outcome::Failed(format!("获取解密密钥 HTTP {}", r.status().as_u16())),
                                Err(e) => return Outcome::Failed(format!("获取解密密钥失败：{e}")),
                            };
                            let kb = match kresp.bytes().await {
                                Ok(b) => b.to_vec(),
                                Err(e) => return Outcome::Failed(format!("读取解密密钥失败：{e}")),
                            };
                            if kb.len() < 16 {
                                return Outcome::Failed(format!("解密密钥长度异常（{} 字节）", kb.len()));
                            }
                            key_cache.insert(sk.uri.clone(), kb.clone());
                            kb
                        }
                    };
                    let plain = match decrypt_aes128(&cipher_buf, &key_bytes, &sk.iv) {
                        Ok(p) => p,
                        Err(e) => return Outcome::Failed(format!("第 {}/{} 个分片解密失败：{e}", i + 1, segs.len())),
                    };
                    if let Err(e) = file.write_all(&plain) {
                        return Outcome::Failed(format!("写入文件失败：{e}"));
                    }
                    total_bytes += plain.len() as u64;
                } else {
                    loop {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => {
                                if let Err(e) = file.write_all(&chunk) {
                                    return Outcome::Failed(format!("写入文件失败：{e}"));
                                }
                                total_bytes += chunk.len() as u64;
                                task.update(|v| v.received = total_bytes);
                            }
                            Ok(None) => break,
                            Err(e) => return Outcome::Failed(format!("第 {}/{} 个分片中断：{e}", i + 1, segs.len())),
                        }
                    }
                }
                done_segs += 1;
                task.set_safe_len(total_bytes);
                task.update(|v| { v.received = total_bytes; v.segments_done = done_segs; });
            }
            drop(file);
            if total_bytes == 0 || done_segs == 0 {
                return Outcome::Failed("下载内容为空".into());
            }
            return Outcome::Done { size: total_bytes, segments: done_segs };
        }

        let (mut received, total, append) = if existing > 0 && status.as_u16() == 206 {
            let total = parse_total_from_content_range(response.headers().get("content-range"))
                .or_else(|| response.content_length().map(|l| existing + l))
                .unwrap_or(0);
            (existing, total, true)
        } else {
            // 服务端忽略 Range（200）或全新下载：从头写
            let total = response.content_length().unwrap_or(0);
            (0u64, total, false)
        };
        let mut response = response;
        let mut file = match std::fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(&*path) {
            Ok(f) => f,
            Err(e) => return Outcome::Failed(format!("创建文件失败：{e}")),
        };
        task.update(|v| {
            v.received = received;
            v.total = total;
            v.format = "mp4".to_string();
            v.path = path.to_string_lossy().to_string();
        });
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if let Err(e) = file.write_all(&chunk) {
                        return Outcome::Failed(format!("写入文件失败：{e}"));
                    }
                    received += chunk.len() as u64;
                    task.update(|v| v.received = received);
                }
                Ok(None) => break,
                Err(e) => return Outcome::Failed(format!("下载中断：{e}")),
            }
        }
        drop(file);
        if received == 0 {
            return Outcome::Failed("下载内容为空".into());
        }
        Outcome::Done { size: received, segments: 0 }
    }

    /// HLS 收尾：fMP4 直接改名；TS 重封装为 MP4 并删除临时文件。返回最终字节数。
    fn finalize_hls(work: &Path, final_path: &Path, is_fmp4: bool) -> Result<u64, String> {
        if is_fmp4 {
            if final_path.exists() { let _ = std::fs::remove_file(final_path); }
            std::fs::rename(work, final_path).map_err(|e| format!("重命名失败：{e}"))?;
            let sz = std::fs::metadata(final_path).map(|m| m.len()).unwrap_or(0);
            if sz == 0 { return Err("MP4 内容为空".into()); }
            return Ok(sz);
        }
        let tmp_out = final_path.with_extension("mp4tmp");
        let sz = crate::mp4remux::remux_ts_to_mp4(work, &tmp_out)?;
        if final_path.exists() { let _ = std::fs::remove_file(final_path); }
        std::fs::rename(&tmp_out, final_path).map_err(|e| { let _ = std::fs::remove_file(&tmp_out); format!("写入 MP4 失败：{e}") })?;
        let _ = std::fs::remove_file(work);
        Ok(sz)
    }

    fn parse_total_from_content_range(v: Option<&reqwest::header::HeaderValue>) -> Option<u64> {
        let s = v?.to_str().ok()?;
        let idx = s.rfind('/')?;
        s[idx + 1..].trim().parse::<u64>().ok()
    }

    fn spawn_worker(app: tauri::AppHandle, task: Arc<Task>, dir: PathBuf, resumed: bool) {
        let url = task.url.clone();
        let headers_json = task.headers.clone();
        let view = task.snapshot();
        let mut path = PathBuf::from(&view.path);
        let worker = task.clone();
        let handle = tauri::async_runtime::spawn(async move {
            let parsed: HashMap<String, String> = serde_json::from_str(&headers_json).unwrap_or_default();
            worker.update(|v| { v.state = "downloading".into(); v.error.clear(); });
            let outcome = run_download(&worker, &url, &parsed, &dir, &mut path, resumed).await;
            // 若期间被暂停/取消（状态已不是 downloading），丢弃本次结果
            let current = worker.state();
            if current != "downloading" { return; }
            match outcome {
                Outcome::Done { size, segments } => {
                    let fmt = worker.snapshot().format;
                    if fmt == "hls-fmp4" || fmt == "hls-ts" {
                        // HLS → MP4：fMP4 本身就是 fragmented MP4（直接改名）；TS 走重封装
                        worker.update(|v| { v.state = "converting".into(); });
                        let work = part_path(&path);
                        match finalize_hls(&work, &path, fmt == "hls-fmp4") {
                            Ok(new_size) => {
                                if worker.state() != "converting" {
                                    // 转换期间被取消：清掉产物
                                    let _ = std::fs::remove_file(&path);
                                    return;
                                }
                                worker.update(|v| {
                                    v.state = "done".into();
                                    v.format = "mp4".into();
                                    v.received = new_size;
                                    v.total = new_size;
                                    v.path = path.to_string_lossy().to_string();
                                    v.note.clear();
                                    if segments > 0 { v.segments_done = segments; }
                                });
                            }
                            Err(e) => {
                                // 转封装失败：保留原始 TS 兜底，避免丢失已下载内容
                                let ts_path = path.with_extension("ts");
                                if std::fs::rename(&work, &ts_path).is_ok() {
                                    let ts_size = std::fs::metadata(&ts_path).map(|m| m.len()).unwrap_or(size);
                                    worker.update(|v| {
                                        v.state = "done".into();
                                        v.format = "ts".into();
                                        v.received = ts_size;
                                        v.total = ts_size;
                                        v.path = ts_path.to_string_lossy().to_string();
                                        v.note = format!("MP4 转换失败（{e}），已保存为 .ts");
                                    });
                                } else {
                                    worker.update(|v| {
                                        v.state = "error".into();
                                        v.error = format!("MP4 转换失败：{e}");
                                    });
                                }
                            }
                        }
                    } else {
                        worker.update(|v| {
                            v.state = "done".into();
                            v.received = size;
                            if v.total > 0 { v.total = v.total.max(size); }
                            v.path = path.to_string_lossy().to_string();
                            if segments > 0 { v.segments_done = segments; }
                        });
                    }
                }
                Outcome::Failed(err) => {
                    worker.update(|v| { v.state = "error".into(); v.error = err; });
                }
            }
            let _ = app;
        });
        let mut g = task.inner.lock().unwrap();
        g.handle = Some(handle);
    }

    pub fn default_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
        use tauri::Manager;
        app.path().download_dir().ok()
            .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("Downloads")))
            .ok_or_else(|| "无法定位系统下载目录".to_string())
    }

    #[tauri::command]
    pub async fn download_default_dir(app: tauri::AppHandle) -> Result<String, String> {
        Ok(default_dir(&app)?.to_string_lossy().to_string())
    }

    #[tauri::command]
    pub async fn download_pick_dir(app: tauri::AppHandle, default_dir: Option<String>) -> Result<Option<String>, String> {
        use tauri_plugin_dialog::DialogExt;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut builder = app.dialog().file().set_title("选择视频下载保存目录");
        if let Some(d) = default_dir {
            if !d.trim().is_empty() && Path::new(&d).is_dir() {
                builder = builder.set_directory(d);
            }
        }
        builder.pick_folder(move |folder| {
            let _ = tx.send(folder);
        });
        let picked = rx.await.map_err(|e| e.to_string())?;
        Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string()))
    }

    #[tauri::command]
    pub async fn download_start(
        app: tauri::AppHandle,
        state: tauri::State<'_, DownloadManager>,
        url: String,
        filename: String,
        headers: String,
        dir: Option<String>,
        title: Option<String>,
    ) -> Result<TaskView, String> {
        if url.trim().is_empty() { return Err("视频地址为空".into()); }
        let target_dir = match dir {
            Some(d) if !d.trim().is_empty() => PathBuf::from(d),
            _ => default_dir(&app)?,
        };
        std::fs::create_dir_all(&target_dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
        let safe = crate::shortfeed::sanitize_file_name(&filename);
        let path = unique_path(&target_dir, &safe, None);
        // 同一地址已有进行中/暂停的任务时直接复用，避免重复下载
        {
            let map = state.tasks.lock().unwrap();
            if let Some(existing) = map.values().find(|t| {
                t.url == url && matches!(t.state().as_str(), "downloading" | "paused")
            }) {
                return Ok(existing.snapshot());
            }
        }
        let id = DownloadManager::new_id();
        let view = TaskView {
            id: id.clone(),
            title: title.unwrap_or_else(|| filename.clone()),
            filename: safe,
            dir: target_dir.to_string_lossy().to_string(),
            path: path.to_string_lossy().to_string(),
            state: "downloading".into(),
            received: 0,
            total: 0,
            segments_done: 0,
            segments_total: 0,
            format: if is_hls_url(&url) { "hls-auto".into() } else { "mp4".into() },
            error: String::new(),
            note: String::new(),
        };
        let task = Arc::new(Task {
            inner: Mutex::new(TaskInner { view: view.clone(), handle: None, safe_len: 0 }),
            url: url.clone(),
            headers: headers.clone(),
            created: DownloadManager::seq(),
        });
        {
            let mut map = state.tasks.lock().unwrap();
            // 清理已完成的旧任务，避免列表无限增长
            map.retain(|_, t| !matches!(t.state().as_str(), "done"));
            map.insert(id, task.clone());
        }
        spawn_worker(app, task, target_dir, false);
        Ok(view)
    }

    #[tauri::command]
    pub async fn download_tasks(state: tauri::State<'_, DownloadManager>) -> Result<Vec<TaskView>, String> {
        let map = state.tasks.lock().unwrap();
        let mut list: Vec<(u64, TaskView)> = map.values().map(|t| (t.created, t.snapshot())).collect();
        list.sort_by_key(|(c, _)| *c);
        Ok(list.into_iter().map(|(_, v)| v).collect())
    }

    fn get_task(state: &tauri::State<'_, DownloadManager>, id: &str) -> Result<Arc<Task>, String> {
        state.tasks.lock().unwrap().get(id).cloned().ok_or_else(|| "下载任务不存在".to_string())
    }

    #[tauri::command]
    pub async fn download_pause(state: tauri::State<'_, DownloadManager>, id: String) -> Result<TaskView, String> {
        let task = get_task(&state, &id)?;
        {
            let mut g = task.inner.lock().unwrap();
            if g.view.state == "downloading" {
                if let Some(h) = g.handle.take() { h.abort(); }
                g.view.state = "paused".into();
                if g.view.format.starts_with("hls") {
                    // 裁掉未写完的分片，保证续传时工作文件的分片边界对齐
                    let safe = g.safe_len;
                    if g.view.received < safe { g.view.received = safe; }
                    let p = g.view.path.clone();
                    if !p.is_empty() {
                        let work = part_path(Path::new(&p));
                        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&work) {
                            let _ = f.set_len(safe);
                        }
                    }
                }
            }
        }
        Ok(task.snapshot())
    }

    #[tauri::command]
    pub async fn download_resume(
        app: tauri::AppHandle,
        state: tauri::State<'_, DownloadManager>,
        id: String,
    ) -> Result<TaskView, String> {
        let task = get_task(&state, &id)?;
        let dir = {
            let mut g = task.inner.lock().unwrap();
            if g.view.state != "paused" && g.view.state != "error" { return Ok(g.view.clone()); }
            g.view.state = "downloading".into();
            g.view.error.clear();
            PathBuf::from(&g.view.dir)
        };
        spawn_worker(app, task.clone(), dir, true);
        Ok(task.snapshot())
    }

    #[tauri::command]
    pub async fn download_cancel(state: tauri::State<'_, DownloadManager>, id: String) -> Result<(), String> {
        let task = match state.tasks.lock().unwrap().remove(&id) { Some(t) => t, None => return Ok(()) };
        let path = {
            let mut g = task.inner.lock().unwrap();
            g.view.state = "cancelled".into();
            if let Some(h) = g.handle.take() { h.abort(); }
            g.view.path.clone()
        };
        if !path.is_empty() {
            let _ = std::fs::remove_file(part_path(Path::new(&path)));
            let _ = std::fs::remove_file(&path);
        }
        Ok(())
    }

    #[tauri::command]
    pub async fn download_remove(state: tauri::State<'_, DownloadManager>, id: String) -> Result<(), String> {
        let task = match state.tasks.lock().unwrap().remove(&id) { Some(t) => t, None => return Ok(()) };
        let (path, was_done) = {
            let mut g = task.inner.lock().unwrap();
            let was_done = g.view.state == "done";
            if let Some(h) = g.handle.take() { h.abort(); }
            g.view.state = "removed".into();
            (g.view.path.clone(), was_done)
        };
        if !was_done && !path.is_empty() {
            let _ = std::fs::remove_file(part_path(Path::new(&path)));
            let _ = std::fs::remove_file(&path);
        }
        Ok(())
    }

    #[tauri::command]
    pub async fn download_clear_done(state: tauri::State<'_, DownloadManager>) -> Result<(), String> {
        let mut map = state.tasks.lock().unwrap();
        map.retain(|_, t| matches!(t.state().as_str(), "downloading" | "paused"));
        Ok(())
    }

    /// 在资源管理器（或对应平台文件管理器）中定位已下载文件。
    #[tauri::command]
    pub async fn download_reveal(path: String) -> Result<(), String> {
        if path.trim().is_empty() { return Ok(()); }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let mut cmd = std::process::Command::new("explorer.exe");
            cmd.arg(format!("/select,{}", path));
            cmd.creation_flags(0x0800_0000);
            cmd.spawn().map_err(|e| e.to_string())?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            let p = PathBuf::from(&path);
            let dir = if p.is_file() { p.parent().map(|x| x.to_path_buf()).unwrap_or_else(|| p.clone()) } else { p };
            let _ = dir;
        }
        Ok(())
    }
}

#[cfg(not(target_os = "android"))]
pub use desktop::*;

#[cfg(target_os = "android")]
#[derive(Default)]
pub struct DownloadManager;

#[cfg(target_os = "android")]
mod stub {
    use super::*;
    fn unsupported() -> String { "Android 端请使用短视频栏的原生下载按钮".into() }
    #[tauri::command]
    pub async fn download_default_dir() -> Result<String, String> { Err(unsupported()) }
    #[tauri::command]
    pub async fn download_pick_dir(_default_dir: Option<String>) -> Result<Option<String>, String> { Err(unsupported()) }
    #[tauri::command]
    pub async fn download_start(_url: String, _filename: String, _headers: String, _dir: Option<String>, _title: Option<String>) -> Result<TaskView, String> { Err(unsupported()) }
    #[tauri::command]
    pub async fn download_tasks() -> Result<Vec<TaskView>, String> { Ok(vec![]) }
    #[tauri::command]
    pub async fn download_pause(_id: String) -> Result<TaskView, String> { Err(unsupported()) }
    #[tauri::command]
    pub async fn download_resume(_id: String) -> Result<TaskView, String> { Err(unsupported()) }
    #[tauri::command]
    pub async fn download_cancel(_id: String) -> Result<(), String> { Ok(()) }
    #[tauri::command]
    pub async fn download_remove(_id: String) -> Result<(), String> { Ok(()) }
    #[tauri::command]
    pub async fn download_clear_done() -> Result<(), String> { Ok(()) }
    #[tauri::command]
    pub async fn download_reveal(_path: String) -> Result<(), String> { Ok(()) }
}
#[cfg(target_os = "android")]
pub use stub::*;
