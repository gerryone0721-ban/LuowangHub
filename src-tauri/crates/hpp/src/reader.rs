//! HPP reader capability validation. Host-owned contract only; no site logic.
use crate::{PluginError, Result};
use serde_json::{json, Map, Value};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_ITEMS: usize = 120;
const MAX_CHAPTERS: usize = 5000;
const MAX_PAGES: usize = 2000;
const MAX_PARAGRAPHS: usize = 4000;

pub fn supports(method: &str) -> bool {
    matches!(
        method,
        "reader.list"
            | "reader.getDetail"
            | "reader.search"
            | "reader.getCategories"
            | "reader.textChapter"
            | "reader.chapter"
    )
}

fn object(v: Value) -> Result<Map<String, Value>> {
    v.as_object()
        .cloned()
        .ok_or_else(|| PluginError::internal("阅读数据必须是对象"))
}

fn id(map: &Map<String, Value>, key: &str) -> Result<String> {
    let value = map
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| PluginError::internal(format!("阅读数据缺少 {key}")))?;
    if value.is_empty() || value.len() > 512 {
        return Err(PluginError::internal(format!("阅读数据 {key} 无效")));
    }
    Ok(value.to_string())
}

fn text(map: &mut Map<String, Value>, key: &str, max: usize) -> Result<()> {
    if let Some(value) = map.get_mut(key) {
        if value.is_null() {
            map.remove(key);
            return Ok(());
        }
        let s = value
            .as_str()
            .ok_or_else(|| PluginError::internal(format!("阅读数据 {key} 必须为字符串")))?;
        if s.chars().count() > max {
            *value = json!(s.chars().take(max).collect::<String>());
        }
    }
    Ok(())
}

fn url(value: Option<&Value>, http: bool, field: &str) -> Result<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let raw = value
        .as_str()
        .ok_or_else(|| PluginError::internal(format!("{field} 必须为字符串")))?;
    if raw.len() > 8192 {
        return Err(PluginError::internal(format!("{field} 过长")));
    }
    let parsed = reqwest::Url::parse(raw).map_err(|_| PluginError::internal(format!("{field} 不是合法地址")))?;
    if parsed.scheme() != "https" && !(http && parsed.scheme() == "http") {
        return Err(PluginError::internal(format!("{field} 必须使用 HTTPS")));
    }
    Ok(Some(raw.to_string()))
}

fn image_ref(value: Option<&Value>, http: bool) -> Result<Option<Value>> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    if let Some(raw) = value.as_str() {
        return Ok(url(Some(&json!(raw)), http, "cover")?.map(Value::String));
    }
    let o = object(value.clone())?;
    let u = url(o.get("url"), http, "cover.url")?
        .ok_or_else(|| PluginError::internal("图片地址缺失"))?;
    let mut out = Map::new();
    out.insert("url".into(), json!(u));
    if let Some(headers) = o.get("headers") {
        let hdr = object(headers.clone())?;
        let mut clean = Map::new();
        for (k, v) in hdr {
            if k.len() <= 128 {
                clean.insert(k, v);
            }
        }
        if !clean.is_empty() {
            out.insert("headers".into(), Value::Object(clean));
        }
    }
    Ok(Some(Value::Object(out)))
}

fn tags(value: Option<&Value>) -> Result<Vec<String>> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let arr = value
        .as_array()
        .ok_or_else(|| PluginError::internal("标签必须是数组"))?;
    let mut out = Vec::new();
    for item in arr.iter().take(60) {
        let s = item
            .as_str()
            .ok_or_else(|| PluginError::internal("标签项必须为字符串"))?;
        out.push(s.chars().take(80).collect());
    }
    Ok(out)
}

fn reader_item(value: Value, http: bool) -> Result<Value> {
    let mut o = object(value)?;
    let item_id = id(&o, "id")?;
    text(&mut o, "title", 300)?;
    o.insert("title".into(), json!(o.get("title").and_then(Value::as_str).unwrap_or("未命名").to_string()));
    text(&mut o, "author", 120)?;
    text(&mut o, "description", 2000)?;
    let cover = image_ref(o.get("cover"), http)?;
    let tags = tags(o.get("tags"))?;
    let kind = match o.get("mediaKind").and_then(Value::as_str) {
        Some("comic") => "comic",
        _ => "novel",
    };
    let mut out = Map::new();
    out.insert("id".into(), json!(item_id));
    out.insert("title".into(), o["title"].clone());
    out.insert("mediaKind".into(), json!(kind));
    if let Some(cover) = cover {
        out.insert("cover".into(), cover);
    }
    if let Some(author) = o.get("author").filter(|v| !v.is_null()) {
        out.insert("author".into(), author.clone());
    }
    if let Some(description) = o.get("description").filter(|v| !v.is_null()) {
        out.insert("description".into(), description.clone());
    }
    if !tags.is_empty() {
        out.insert("tags".into(), json!(tags));
    }
    if let Some(chapters) = o.get("chapters") {
        out.insert("chapters".into(), chapters_list(chapters)?);
    }
    Ok(Value::Object(out))
}

fn chapters_list(value: &Value) -> Result<Value> {
    let arr = value
        .as_array()
        .ok_or_else(|| PluginError::internal("章节列表必须是数组"))?;
    let mut out = Vec::with_capacity(arr.len().min(MAX_CHAPTERS));
    for item in arr.iter().take(MAX_CHAPTERS) {
        let mut o = object(item.clone())?;
        let cid = id(&o, "id")?;
        text(&mut o, "title", 300)?;
        let mut clean = Map::new();
        clean.insert("id".into(), json!(cid));
        clean.insert(
            "title".into(),
            json!(o.get("title").and_then(Value::as_str).unwrap_or("未命名章节").to_string()),
        );
        if let Some(count) = o.get("count").and_then(Value::as_u64) {
            clean.insert("count".into(), json!(count));
        }
        out.push(Value::Object(clean));
    }
    Ok(Value::Array(out))
}

fn page_of(v: Value, http: bool) -> Result<Value> {
    let mut o = object(v)?;
    let items = o
        .remove("items")
        .ok_or_else(|| PluginError::internal("阅读列表缺少 items"))?;
    let arr = items
        .as_array()
        .ok_or_else(|| PluginError::internal("阅读列表 items 必须是数组"))?;
    let mut out = Vec::with_capacity(arr.len().min(MAX_ITEMS));
    for item in arr.iter().take(MAX_ITEMS) {
        out.push(reader_item(item.clone(), http)?);
    }
    let mut result = Map::new();
    result.insert("items".into(), Value::Array(out));
    result.insert(
        "hasNext".into(),
        json!(o.get("hasNext").and_then(Value::as_bool).unwrap_or(false)),
    );
    if let Some(page) = o.get("page").and_then(Value::as_u64) {
        result.insert("page".into(), json!(page));
    }
    Ok(Value::Object(result))
}

pub fn validate(method: &str, v: Value, http: bool, _warnings: &mut Vec<String>) -> Result<Value> {
    let estimated = serde_json::to_vec(&v).map(|b| b.len()).unwrap_or(0);
    if estimated > MAX_BYTES {
        return Err(PluginError::internal("阅读数据超过 8 MiB 限额"));
    }
    match method {
        "reader.list" | "reader.search" => page_of(v, http),
        "reader.getCategories" => {
            let o = object(v)?;
            let arr = o
                .get("categories")
                .and_then(Value::as_array)
                .ok_or_else(|| PluginError::internal("分类数据缺少 categories"))?;
            let mut out = Vec::new();
            for item in arr.iter().take(120) {
                let mut c = object(item.clone())?;
                let cid = id(&c, "id")?;
                text(&mut c, "label", 120)?;
                out.push(json!({
                    "id": cid,
                    "label": c.get("label").and_then(Value::as_str).unwrap_or("未命名").to_string()
                }));
            }
            Ok(json!({ "categories": out }))
        }
        "reader.getDetail" => reader_item(v, http),
        "reader.textChapter" => {
            let mut o = object(v)?;
            text(&mut o, "title", 300)?;
            let paragraphs = o
                .remove("paragraphs")
                .and_then(|p| p.as_array().map(|a| a.to_vec()))
                .ok_or_else(|| PluginError::internal("正文缺少 paragraphs"))?;
            let mut clean = Vec::with_capacity(paragraphs.len().min(MAX_PARAGRAPHS));
            for p in paragraphs.iter().take(MAX_PARAGRAPHS) {
                let s = p.as_str().ok_or_else(|| PluginError::internal("正文段落必须是字符串"))?;
                clean.push(json!(s.chars().take(10000).collect::<String>()));
            }
            let mut result = Map::new();
            result.insert(
                "title".into(),
                json!(o.get("title").and_then(Value::as_str).unwrap_or("").to_string()),
            );
            result.insert("paragraphs".into(), Value::Array(clean));
            Ok(Value::Object(result))
        }
        "reader.chapter" => {
            let mut o = object(v)?;
            text(&mut o, "title", 300)?;
            let pages = o
                .remove("pages")
                .and_then(|p| p.as_array().map(|a| a.to_vec()))
                .ok_or_else(|| PluginError::internal("图集缺少 pages"))?;
            let mut clean = Vec::with_capacity(pages.len().min(MAX_PAGES));
            for p in pages.iter().take(MAX_PAGES) {
                let mut page = if let Some(raw) = p.as_str() {
                    let mut m = Map::new();
                    m.insert("url".into(), json!(raw));
                    m
                } else {
                    object(p.clone())?
                };
                let u = url(page.get("url"), http, "pages.url")?
                    .ok_or_else(|| PluginError::internal("图片页缺少 url"))?;
                page.insert("url".into(), json!(u));
                let mut entry = Map::new();
                entry.insert("url".into(), json!(u));
                if let Some(headers) = page.get("headers") {
                    let hdr = object(headers.clone())?;
                    let mut safe = Map::new();
                    for (k, val) in hdr.iter().take(16) {
                        if k.len() <= 128 && val.is_string() {
                            safe.insert(k.clone(), val.clone());
                        }
                    }
                    if !safe.is_empty() {
                        entry.insert("headers".into(), Value::Object(safe));
                    }
                }
                clean.push(Value::Object(entry));
            }
            let mut result = Map::new();
            if let Some(title) = o.get("title").filter(|v| !v.is_null()) {
                result.insert("title".into(), title.clone());
            }
            result.insert("pages".into(), Value::Array(clean));
            Ok(Value::Object(result))
        }
        _ => Err(PluginError::new("UNSUPPORTED", "未知阅读能力")),
    }
}
