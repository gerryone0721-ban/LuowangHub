import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { platform } from "../environment";

/** 遵循《短视频刷流模块 · 软件师交接规格》2.1 数据契约 */
export type ShortFeedMaps = {
  listPath?: string;
  videoPaths?: string[];
  coverPaths?: string[];
  titlePaths?: string[];
  nextPagePath?: string;
};
export type ShortFeedSource = {
  id: string;
  name: string;
  enabled: boolean;
  url: string;
  method: string;
  headers: Record<string, string>;
  maps: ShortFeedMaps;
  note?: string;
};
export type ShortFeedConfig = { activeSourceId: string | null; sources: ShortFeedSource[] };
export type FeedItem = { video: string; cover: string; title: string; raw: Record<string, unknown> };
export type ProxyResult = {
  ok: boolean;
  status: number;
  contentType?: string;
  elapsedMs?: number;
  body: string;
  finalUrl?: string;
  truncated?: boolean;
  error?: string;
};

export const isAndroidHost = platform === "android";
const LS_KEY = "shortfeed_links_config";

const DEFAULT_FEED_URL = "https://bad.news/api/porn-short";
const DEFAULT_SOURCE_NAME = "bad.news 短视频";

const defaultConfig: ShortFeedConfig = {
  activeSourceId: "demo-local",
  sources: [{
    id: "demo-local",
    name: DEFAULT_SOURCE_NAME,
    enabled: true,
    url: DEFAULT_FEED_URL,
    method: "GET",
    headers: { Accept: "application/json" },
    maps: {
      listPath: "data",
      videoPaths: ["definitionURL", "definitionurl", "url", "video_url", "download_url", "preview_mp4"],
      coverPaths: ["cover", "coverUrl", "cover_small", "image", "imageUrl"],
      titlePaths: ["title", "name", "jp_title"],
      nextPagePath: "next_page",
    },
    note: "字段映射可按「测试」返回的真实 JSON 调整；请仅接入自有或已授权的合规内容源",
  }],
};

/** 旧版默认演示地址（192.168.10.5:8766）自动升级为新默认接口地址，保留用户改过的字段映射。 */
function migrateLegacyLink(config: ShortFeedConfig): { config: ShortFeedConfig; changed: boolean } {
  let changed = false;
  const sources = config.sources.map((src) => {
    if (!src.url || !/192\.168\.10\.5:8766/.test(src.url)) return src;
    changed = true;
    return {
      ...src,
      url: DEFAULT_FEED_URL,
      name: src.name === "本地演示源" ? DEFAULT_SOURCE_NAME : src.name,
    };
  });
  return { config: changed ? { ...config, sources } : config, changed };
}

export async function getLinks(): Promise<ShortFeedConfig> {
  let cfg: ShortFeedConfig = defaultConfig;
  if (!isAndroidHost) {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as ShortFeedConfig;
        if (parsed && Array.isArray(parsed.sources)) cfg = parsed;
      }
    } catch { /* ignore */ }
  } else {
    const remote = await invoke<ShortFeedConfig>("shortfeed_get_links");
    if (remote && Array.isArray(remote.sources)) cfg = remote;
  }
  const migrated = migrateLegacyLink(cfg);
  if (migrated.changed) {
    try { await saveLinks(migrated.config); } catch { /* 保存失败仍返回迁移后的配置 */ }
  }
  return migrated.config;
}

/** 是否运行在 Tauri 桌面外壳内（非浏览器预览）。桌面端代理走 Rust，避免 WebView 跨域拦截。 */
const hasTauriRuntime = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export async function saveLinks(config: ShortFeedConfig): Promise<void> {
  if (!isAndroidHost) {
    localStorage.setItem(LS_KEY, JSON.stringify(config));
    return;
  }
  await invoke("shortfeed_save_links", { config: JSON.stringify(config) });
}

export async function proxy(payload: { url: string; method?: string; headers?: Record<string, string> }): Promise<ProxyResult> {
  const method = payload.method || "GET";
  const headers = payload.headers || {};
  if (!isAndroidHost && !hasTauriRuntime) {
    const started = Date.now();
    try {
      const resp = await fetch(payload.url, { method, headers });
      const body = await resp.text();
      return { ok: resp.ok, status: resp.status, body, finalUrl: resp.url, elapsedMs: Date.now() - started };
    } catch (e) {
      return { ok: false, status: 0, body: "", error: String(e) };
    }
  }
  return invoke<ProxyResult>("shortfeed_proxy", {
    url: payload.url,
    method,
    headers: JSON.stringify(headers),
  });
}

export type DownloadResult = { ok: boolean; path?: string; size?: number; segments?: number; format?: string; error?: string };
export type ProbeResult = {
  ok: boolean; status: number; contentType?: string; contentRange?: string;
  contentLength?: string; finalUrl?: string; elapsedMs?: number; error?: string;
};

/** 取桌面端本地视频中继基址（Rust 在 127.0.0.1 随机端口启动）；不可用时返回空串。 */
export async function relayBase(): Promise<string> {
  if (isAndroidHost) return "";
  try {
    return await invoke<string>("shortfeed_relay_base");
  } catch {
    return "";
  }
}

/** 探测视频地址可达性（Rust 侧只取前 2KB），用于播放失败时诊断。 */
export async function probeMedia(url: string, headers: Record<string, string> = {}): Promise<ProbeResult | null> {
  if (isAndroidHost) return null;
  try {
    return await invoke<ProbeResult>("shortfeed_probe_media", { url, headers: JSON.stringify(headers || {}) });
  } catch {
    return null;
  }
}

/** 桌面端下载视频到系统「下载」文件夹（Rust 流式写盘）；Android 端由原生覆盖层的下载按钮处理。 */
export async function downloadVideoNative(
  url: string, title: string, headers: Record<string, string> = {},
): Promise<DownloadResult> {
  if (isAndroidHost) return { ok: false, error: "Android 端请使用播放页右侧下载按钮" };
  try {
    const res = await invoke<DownloadResult>("shortfeed_download", {
      url, filename: title || "短视频", headers: JSON.stringify(headers || {}),
    });
    return res && typeof res === "object" ? res : { ok: false, error: "下载返回为空" };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

export async function playNative(opts: {
  url: string; title: string; source: string; cover: string; bottomInset: number;
  index?: number; total?: number;
}): Promise<void> {
  if (!isAndroidHost) return;
  await invoke("shortfeed_play", { ...opts, index: opts.index ?? 0, total: opts.total ?? 0 });
}

/** 把整份解析后的视频列表交给原生，滑动切换由原生直接完成。 */
export async function setItemsNative(opts: {
  items: FeedItem[]; index: number; bottomInset: number; source: string;
}): Promise<void> {
  if (!isAndroidHost) return;
  const payload = opts.items.map((it) => ({
    video: it.video, title: it.title, cover: it.cover, source: opts.source,
  }));
  await invoke("shortfeed_set_items", {
    items: JSON.stringify(payload),
    index: opts.index,
    bottomInset: opts.bottomInset,
  });
}

export async function stopNative(): Promise<void> {
  if (!isAndroidHost) return;
  await invoke("shortfeed_stop");
}

/** 进入短视频栏时让原生重新汇集多页视频池并随机起播；bottomInset 为底部菜单栏物理像素高度。 */
export async function refreshNative(bottomInset = 0): Promise<void> {
  if (!isAndroidHost) return;
  await invoke("shortfeed_refresh", { bottomInset });
}

/** 进入「已收藏」栏目：本机收藏列表作为播放池，随机起播。 */
export async function openFavoritesNative(bottomInset = 0, shuffle = true): Promise<void> {
  if (!isAndroidHost) return;
  await invoke("shortfeed_open_favorites", { bottomInset, shuffle });
}

export interface FavoriteItem {
  video: string; title: string; cover: string; source: string; addedAt?: number;
}

export async function getFavoritesNative(): Promise<FavoriteItem[]> {
  if (!isAndroidHost) return [];
  try {
    const res = await invoke<{ items?: string | FavoriteItem[] }>("shortfeed_get_favorites");
    let arr: unknown = res?.items;
    if (typeof arr === "string") {
      try { arr = JSON.parse(arr); } catch { arr = []; }
    }
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is FavoriteItem => !!x && typeof (x as FavoriteItem).video === "string");
  } catch {
    return [];
  }
}

export async function toggleMuteNative(): Promise<boolean> {
  if (!isAndroidHost) return true;
  const result = await invoke<{ muted: boolean }>("shortfeed_toggle_mute");
  return !!result?.muted;
}

export async function setInteractionsNative(liked: boolean, favorited: boolean): Promise<void> {
  if (!isAndroidHost) return;
  await invoke("shortfeed_set_interactions", { liked, favorited });
}

export async function exportConfigNative(): Promise<string> {
  if (!isAndroidHost) {
    const blob = new Blob([JSON.stringify(await getLinks(), null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "links.json";
    a.click();
    return "links.json";
  }
  const result = await invoke<{ path: string }>("shortfeed_export_config");
  return result?.path || "";
}

/** 取回原生播放事件队列（普通 App 命令，不受插件事件 ACL 限制） */
export async function takeEvents(): Promise<Array<{ event: string; payload: unknown }>> {
  if (!isAndroidHost) return [];
  try {
    const res = await invoke<{ events?: Array<{ event: string; payload: unknown }> }>("shortfeed_take_events");
    return Array.isArray(res?.events) ? res.events.map((e) => {
      let payload = e.payload;
      if (typeof payload === "string") {
        try { payload = JSON.parse(payload); } catch { payload = {}; }
      }
      return { event: e.event, payload };
    }) : [];
  } catch {
    return [];
  }
}

export async function onShortFeedEvent<T>(event: string, cb: (payload: T) => void): Promise<() => void> {
  const listener = await addPluginListener("shortfeed", event, cb);
  return () => { void listener.unregister(); };
}

function getByPath(obj: unknown, path?: string): unknown {
  if (!path) return obj;
  return String(path).split(".").reduce<unknown>((acc, key) => {
    if (acc == null || typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);
}

function firstField(obj: Record<string, unknown>, paths?: string[]): string {
  for (const p of paths || []) {
    const v = getByPath(obj, p);
    if (v != null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

const DEFAULT_VIDEO_PATHS = [
  "definitionURL", "definitionurl", "definitionUrl", "url", "video_url", "videoUrl",
  "download_url", "downloadUrl", "preview_mp4", "play_url", "playUrl", "video", "src",
  "stream_url", "m3u8", "hls_url",
];
const DEFAULT_COVER_PATHS = ["cover", "coverUrl", "cover_small", "image", "imageUrl", "thumbnail", "pic"];
const DEFAULT_TITLE_PATHS = ["title", "name", "jp_title", "desc", "caption"];
const LIST_PATH_CANDIDATES = [
  "data", "items", "list", "videos", "results", "rows", "records", "content",
  "data.list", "data.items", "data.videos", "data.rows", "data.results",
  "result.list", "result.items", "result.data", "response.data", "payload.list",
];

function isMediaUrl(v: unknown): boolean {
  return typeof v === "string" && /^https?:\/\//i.test(v.trim()) && !/\.(jpg|jpeg|png|gif|webp)(\?|$|#)/i.test(v.trim());
}

function rowToItem(row: unknown, i: number, maps?: ShortFeedMaps): FeedItem | null {
  if (typeof row === "string" && isMediaUrl(row)) {
    return { video: row.trim(), cover: "", title: `视频 ${i + 1}`, raw: {} };
  }
  const obj = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
  const video = firstField(obj, [...(maps?.videoPaths?.length ? maps.videoPaths : []), ...DEFAULT_VIDEO_PATHS]);
  if (!video || !isMediaUrl(video)) return null;
  return {
    video,
    cover: firstField(obj, [...(maps?.coverPaths?.length ? maps.coverPaths : []), ...DEFAULT_COVER_PATHS]),
    title: firstField(obj, [...(maps?.titlePaths?.length ? maps.titlePaths : []), ...DEFAULT_TITLE_PATHS]) || `视频 ${i + 1}`,
    raw: obj,
  };
}

/** 深度兜底查找：响应结构未知时，找到第一个包含有效视频直链的数组。 */
function findVideoArray(node: unknown, maps: ShortFeedMaps | undefined, depth: number): unknown[] | null {
  if (depth > 5 || !node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    if (node.some((row, i) => !!rowToItem(row, i, maps))) return node;
    return null;
  }
  for (const value of Object.values(node as Record<string, unknown>)) {
    const found = findVideoArray(value, maps, depth + 1);
    if (found) return found;
  }
  return null;
}

/** 把链接里的 {page} / {{page}} 占位符替换为实际页码。 */
export function resolvePageUrl(url: string, page: number): string {
  return String(url || "").replace(/\{\{?page\}?\}/gi, String(Math.max(1, Number(page) || 1)));
}

/** 若当前链接带 {page} 占位符，返回下一页地址；否则返回空串。 */
export function tryNextPageUrl(url: string, currentPage: number): string {
  if (!/\{\{?page\}?\}/i.test(String(url || ""))) return "";
  return resolvePageUrl(url, (Number(currentPage) || 1) + 1);
}

/** 依据当前页地址推断 /page-N 或 ?page=N 形式的下一页地址。 */
function buildPageUrl(baseUrl: string, page: number): string {
  const n = Math.max(2, Number(page) || 2);
  if (!baseUrl) return "";
  try {
    const u = new URL(baseUrl);
    const m = u.pathname.match(/^(.*)\/page-\d+\/?$/i);
    if (m) { u.pathname = `${m[1]}/page-${n}`; return u.toString(); }
    u.searchParams.set("page", String(n));
    return u.toString();
  } catch { return ""; }
}

function looksLikePageUrl(value: string): boolean {
  if (!/^(\/|\?|https?:\/\/)/i.test(value)) return false;
  return !/\.(mp4|m4v|m3u8|jpg|jpeg|png|webp)(\?|$|#)/i.test(value)
    && !/video\.twimg\.com|pbs\.twimg\.com/i.test(value);
}

/** 当接口不返回 next_page 时，按常见分页约定自动探测下一页。 */
export type PageMode = "query:page" | "path:page" | "query:p" | "query:offset";
export const PAGE_MODES: PageMode[] = ["query:page", "path:page", "query:p", "query:offset"];

export function pageCandidateUrl(url: string, page: number, mode: PageMode, pageSize = 25): string {
  const n = Math.max(2, Number(page) || 2);
  try {
    const u = new URL(url);
    if (mode === "path:page") {
      u.pathname = `${u.pathname.replace(/\/$/, "")}/page-${n}`;
      return u.toString();
    }
    const key = mode === "query:p" ? "p" : mode === "query:offset" ? "offset" : "page";
    const val = mode === "query:offset" ? String((n - 1) * Math.max(1, pageSize)) : String(n);
    u.searchParams.set(key, val);
    return u.toString();
  } catch { return ""; }
}

/** 解析视频列表：兼容根数组、点号路径、嵌套列表、纯 URL 字符串与 nextPagePath 分页。 */
export function parseFeed(data: unknown, maps?: ShortFeedMaps, baseUrl = ""): { items: FeedItem[]; nextUrl: string } {
  let parsed = data;
  if (typeof data === "string") {
    try { parsed = JSON.parse(data); } catch { parsed = data; }
  }
  if (typeof parsed === "string" && /^https?:\/\//i.test(parsed.trim())) {
    return { items: [{ video: parsed.trim(), cover: "", title: "单条视频", raw: {} }], nextUrl: "" };
  }
  if (!parsed || typeof parsed !== "object") return { items: [], nextUrl: "" };

  const root = parsed as Record<string, unknown>;
  let list: unknown = getByPath(root, maps?.listPath);
  if (!Array.isArray(list)) {
    list = Array.isArray(parsed) ? parsed : null;
  }
  if (!Array.isArray(list)) {
    for (const p of LIST_PATH_CANDIDATES) {
      const v = getByPath(root, p);
      if (Array.isArray(v)) { list = v; break; }
    }
  }
  if (!Array.isArray(list)) list = findVideoArray(root, maps, 0);

  let rawNext = firstField(root, [
    maps?.nextPagePath || "",
    "next_page", "nextPage", "next_url", "nextUrl", "next",
  ]);
  // 通用兜底：顶层若存在 next / page / cursor / more 等字段且值像分页地址，则采用。
  if (!rawNext) {
    for (const [k, v] of Object.entries(root)) {
      if (typeof v !== "string" || !v.trim() || !/next|page|cursor|more|after|url|link/i.test(k)) continue;
      if (looksLikePageUrl(v.trim())) { rawNext = v.trim(); break; }
    }
  }
  let nextUrl = "";
  if (rawNext) {
    if (/^https?:\/\//i.test(rawNext)) nextUrl = rawNext;
    else if (/^\d+$/.test(rawNext)) nextUrl = buildPageUrl(baseUrl, Number(rawNext));
    else if (/^(\/|\?)/.test(rawNext)) {
      try { nextUrl = new URL(rawNext, baseUrl).toString(); } catch { nextUrl = ""; }
    }
  }
  // 无直接下一页地址时，若响应同时给出当前页与总页数，按 URL 规律推算下一页。
  if (!nextUrl && baseUrl) {
    const cur = Number(firstField(root, ["page", "page_no", "current_page", "pageNum"]));
    const total = Number(firstField(root, ["total_page", "totalPage", "pages", "page_count", "totalPages"]));
    const hasMore = firstField(root, ["has_more", "hasMore", "has_next", "hasNext"]);
    if (cur > 0 && ((total > cur) || /^(1|true)$/i.test(hasMore))) {
      nextUrl = buildPageUrl(baseUrl, cur + 1);
    }
  }
  if (!Array.isArray(list)) return { items: [], nextUrl };
  const items = list.map((row, i) => rowToItem(row, i, maps)).filter((x): x is FeedItem => !!x);
  return { items, nextUrl };
}

export function activeSource(config: ShortFeedConfig): ShortFeedSource | null {
  return config.sources.find((s) => s.id === config.activeSourceId)
    || config.sources.find((s) => s.enabled)
    || null;
}
