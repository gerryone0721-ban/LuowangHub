/* Clean, self-authored Park-compatible bridge for HPP reader plugins.
 * Licensed under PolyForm-Noncommercial-1.0.0 (same as this repository).
 * No upstream source code is copied. All I/O goes through the injected hg API.
 * This file is inlined verbatim by tools/convert-park-sources.mjs.
 */
function createParkBridge(hg) {
  const CODE = {
    CONFIG: "INVALID_ARGUMENT", NOT_FOUND: "NOT_FOUND", HTTP: "UPSTREAM_ERROR",
    PARSE: "UPSTREAM_CHANGED", NETWORK: "NETWORK", TIMEOUT: "TIMEOUT",
    AUTH: "AUTH_REQUIRED", UNSUPPORTED: "UNSUPPORTED", RATE_LIMITED: "RATE_LIMITED",
    AUTH_REQUIRED: "AUTH_REQUIRED", AUTH_INVALID: "AUTH_INVALID", AUTH_EXPIRED: "AUTH_EXPIRED",
    UPSTREAM_ERROR: "UPSTREAM_ERROR", UPSTREAM_CHANGED: "UPSTREAM_CHANGED",
    INVALID_ARGUMENT: "INVALID_ARGUMENT", INTERACTION_REQUIRED: "INTERACTION_REQUIRED",
    CONTENT_LOCKED: "CONTENT_LOCKED", CANCELLED: "CANCELLED", STORAGE_FULL: "STORAGE_FULL",
    INTERNAL: "INTERNAL",
  };
  const CODE_ALIAS = {
    LOGIN_REQUIRED: "AUTH_REQUIRED", AUTH: "AUTH_REQUIRED", BLOCKED: "UPSTREAM_ERROR",
  };
  function parkError(code, message, options) {
    const raw = String(code || "INTERNAL").toUpperCase();
    const mapped = CODE_ALIAS[raw] || raw;
    const normalized = CODE[mapped] || "INTERNAL";
    const opts = options && typeof options === "object" ? options : {};
    let text = String(message || "插件出错");
    if (opts.params && typeof opts.params === "object") {
      text = text.replace(/\{(value\d+)\}/g, (_, key) =>
        opts.params[key] === undefined ? "" : String(opts.params[key]));
    }
    const details = {};
    if (opts.status !== undefined) details.status = opts.status;
    if (opts.response !== undefined) details.response = opts.response;
    if (opts.retryAfterSec !== undefined) details.retryAfterSec = opts.retryAfterSec;
    return new hg.PluginError(normalized, text, Object.keys(details).length ? { details } : undefined);
  }
  function bytes(value) {
    if (value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return new Uint8Array(value);
    return hg.codec.utf8Encode(String(value ?? ""));
  }
  function hex(bytesLike) {
    try { return String(hg.codec.hexEncode(bytes(bytesLike)) || ""); }
    catch { return ""; }
  }
  function unescapeHtml(raw) {
    return String(raw == null ? "" : raw)
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
      .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
  }
  /** Wrap a host-provided HPP node object (returned by hg.html.parse/select) with DOM names.
   * Never pass the wrapper or host node object back as a numeric handle: HPP's pack() walks
   * object getters, which would recurse infinitely. Host node methods carry the handle itself. */
  function wrapNode(hostNode) {
    if (!hostNode || typeof hostNode !== "object") return null;
    const node = {
      get nodeName() { return String(hostNode.tag || "").toUpperCase(); },
      get tagName() { return node.nodeName; },
      get className() { return node.getAttribute("class") || ""; },
      get textContent() { return String(hostNode.text?.() || ""); },
      get innerHTML() { return String(hostNode.html?.() || ""); },
      get outerHTML() { return String(hostNode.outerHtml?.() || ""); },
      getAttribute(name) {
        const value = hostNode.attr(String(name));
        return value === undefined || value === null ? null : String(value);
      },
      hasAttribute(name) { return node.getAttribute(name) !== null; },
      querySelector(selector) { return wrapNode(hostNode.first?.(String(selector))); },
      querySelectorAll(selector) {
        const list = hostNode.select?.(String(selector));
        return Array.isArray(list) ? list.map(wrapNode) : [];
      },
      get children() {
        const list = hostNode.children?.();
        return Array.isArray(list) ? list.map(wrapNode) : [];
      },
      get parentElement() { return wrapNode(hostNode.parent?.()); },
      get nextElementSibling() { return wrapNode(hostNode.nextSibling?.()); },
      remove() { try { hostNode.remove?.(); } catch { /* no-op */ } },
      closest(selector) { return wrapNode(hostNode.closest?.(String(selector))); },
    };
    return node;
  }
  function sameOriginAllowed(raw, domains) {
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:" && u.protocol !== "http:") return false;
      if (!Array.isArray(domains) || !domains.length) return true;
      const host = u.hostname.toLowerCase();
      return domains.some(d => {
        const s = String(d || "").toLowerCase().split(":")[0];
        return s && (host === s || host.endsWith("." + s));
      });
    } catch { return false; }
  }
  function toAbs(value, base) {
    const raw = String(value || "").trim().replace(/^\/\//, "https://");
    if (!raw || /^(data:|javascript:|blob:)/i.test(raw)) return "";
    try {
      const u = new URL(raw, base || undefined);
      if (u.protocol !== "https:" && u.protocol !== "http:") return "";
      return u.href;
    } catch { return ""; }
  }
  function appendParams(url, params) {
    if (!params || typeof params !== "object") return url;
    try {
      const u = new URL(url);
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === "") continue;
        u.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      }
      return u.href;
    } catch { return url; }
  }
  function toBase64(bytesLike) {
    const src = bytesLike instanceof Uint8Array ? bytesLike : new Uint8Array(bytesLike || []);
    return hg.codec.base64Encode ? String(hg.codec.base64Encode(src)) : "";
  }
  const http = {
    invocation: "init",
    async request(url, options) {
      const opts = options || {};
      let full = toAbs(url, opts.base);
      if (!full) throw parkError("CONFIG", "请求地址无效");
      if (opts.params) full = appendParams(full, opts.params);
      if (opts.query) full = appendParams(full, opts.query);
      const method = String(opts.method || "GET").toUpperCase();
      const headers = Object.assign({}, opts.headers || {});
      if (opts.referer && !headers.Referer) headers.Referer = opts.referer;
      if (opts.cookie && !headers.Cookie) headers.Cookie = opts.cookie;
      let body = opts.body;
      if (opts.form !== undefined) {
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries(opts.form)) {
          if (v !== undefined && v !== null) form.set(k, String(v));
        }
        body = form.toString();
        if (!headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/x-www-form-urlencoded";
      } else if (opts.json !== undefined) {
        body = JSON.stringify(opts.json);
        if (!headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";
      }
      const wantBase64 = String(opts.responseType || "").toLowerCase() === "base64";
      const res = await hg.http.fetch({
        url: full, method, headers, body,
        responseType: wantBase64 ? "bytes" : "text",
        redirect: "follow", maxBytes: opts.maxBytes || 4 * 1024 * 1024,
      });
      const raw = res.data;
      const textBody = typeof raw === "string" ? raw
        : raw instanceof Uint8Array ? String(hg.codec.decodeText ? hg.codec.decodeText(raw, "utf-8") : "")
        : JSON.stringify(raw ?? "");
      const bodyValue = wantBase64 ? toBase64(raw instanceof Uint8Array ? raw : []) : textBody;
      return {
        ok: !!res.ok, status: res.status, url: res.url || full,
        body: bodyValue, data: bodyValue, headers: res.headers || {},
        // Park sources call response.json()/text() synchronously.
        text: () => bodyValue,
        json: () => JSON.parse(bodyValue),
      };
    },
    get(url, options) { return http.request(url, Object.assign({}, options, { method: "GET" })); },
    post(url, options) { return http.request(url, Object.assign({}, options, { method: "POST" })); },
    async text(url, options) {
      const r = await http.request(url, Object.assign({}, options, { responseType: "text" }));
      return typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    },
    async json(url, options) {
      const r = await http.request(url, Object.assign({}, options, { responseType: "text" }));
      return typeof r.body === "string" ? JSON.parse(r.body) : r.body;
    },
    ensureOk(r) {
      if (!r || r.ok === false || (r.status >= 400)) {
        throw parkError("HTTP", `上游返回 ${r ? r.status || "未知状态" : "空响应"}`, { status: r && r.status });
      }
      return r;
    },
  };
  const utils = {
    toInt(value, fallback = 0) {
      const n = parseInt(String(value ?? "").replace(/[^\d.-]/g, ""), 10);
      return Number.isFinite(n) ? n : fallback;
    },
    toFloat(value, fallback = 0) {
      const n = parseFloat(String(value ?? "").replace(/[^\d.-]/g, ""));
      return Number.isFinite(n) ? n : fallback;
    },
    formatDate(value) {
      if (value == null || value === "") return "";
      const d = typeof value === "number" || /^\d{10,13}$/.test(String(value))
        ? new Date(Number(value) < 1e11 ? Number(value) * 1000 : Number(value)) : new Date(value);
      if (isNaN(d.getTime())) return String(value).slice(0, 30);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    },
    lruMap(capacity = 64) {
      const cap = Math.max(1, Math.min(2000, Number(capacity) || 64));
      const map = new Map();
      return {
        get size() { return map.size; },
        get(k) { if (!map.has(k)) return undefined; const v = map.get(k); map.delete(k); map.set(k, v); return v; },
        set(k, v) { map.delete(k); map.set(k, v); if (map.size > cap) map.delete(map.keys().next().value); return this; },
        has: k => map.has(k), delete: k => map.delete(k), clear: () => map.clear(),
        keys: () => map.keys(), values: () => map.values(),
      };
    },
    rateLimiter(interval = 300) {
      const gap = Math.max(0, Math.min(10000, Number(interval) || 0));
      let nextAt = 0;
      return async () => {
        const now = Date.now();
        if (nextAt > now) await new Promise(resolve => { try { setTimeout(resolve, nextAt - now); } catch { resolve(); } });
        nextAt = Date.now() + gap;
      };
    },
    async mapLimit(items, limit, worker) {
      const list = Array.isArray(items) ? items : [];
      const out = new Array(list.length);
      const conc = Math.max(1, Math.min(8, Number(limit) || 3));
      let cursor = 0;
      const run = async () => {
        while (cursor < list.length) {
          const i = cursor++;
          out[i] = await worker(list[i], i);
        }
      };
      await Promise.all(Array.from({ length: Math.min(conc, list.length) }, run));
      return out;
    },
  };
  const crypto = {
    md5Hex: async data => hex(hg.crypto.digest("md5", bytes(data))),
    sha1Hex: async data => hex(hg.crypto.digest("sha1", bytes(data))),
    sha256Hex: async data => hex(hg.crypto.digest("sha256", bytes(data))),
    hmacSha256Hex: async (key, data) => hex(hg.crypto.hmac("sha256", bytes(key), bytes(data))),
    uuid: () => hg.crypto.randomUUID(),
    aesEcbDecrypt: async (cipherText, hexKey) => {
      const plain = hg.crypto.aesDecrypt(
        { mode: "ecb", padding: "pkcs7", key: hg.codec.hexDecode(String(hexKey || "")) },
        hg.codec.base64Decode(String(cipherText || ""))
      );
      return hg.codec.decodeText(plain, "utf-8");
    },
  };
  const Park = {
    register(plugin) { Park._registered = plugin; },
    unregister() { Park._registered = null; },
    error: parkError,
    log: hg.log,
    crypto,
    utils,
    codec: hg.codec,
    __pending: [],
    enableUpdateSubscriptions() { /* 阅读源更新订阅由宿主插件管理处理 */ },
    comments: { html: () => "", text: () => "", url: () => "" },
    html: {
      parse(html) { return wrapNode(hg.html.parse(String(html || ""))); },
      text(node) { return node ? String(node.textContent || node.text?.() || "").replace(/\s+/g, " ").trim() : ""; },
      strip(html) { return unescapeHtml(String(html || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim(); },
      unescape: unescapeHtml,
      paragraphs(node) {
        if (!node) return [];
        const blocks = node.querySelectorAll ? node.querySelectorAll("p,br,div") : [];
        const out = [];
        for (const b of blocks) {
          const t = Park.html.text(b);
          if (t) out.push(t);
        }
        return out.length ? out : (Park.html.text(node) ? Park.html.text(node).split(/\n+/) : []);
      },
    },
    url: {
      site(plugin, value) {
        const full = toAbs(value);
        if (!full) return false;
        return sameOriginAllowed(full, (plugin && plugin.domains) || []);
      },
      parse(href, base, domains) {
        const full = toAbs(href, base);
        if (!full || (domains && !sameOriginAllowed(full, domains))) return null;
        try {
          const u = new URL(full);
          return { href: u.href, origin: u.origin, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash };
        } catch { return null; }
      },
      response(target, res, fallback) { try { return new URL((res && res.url) || fallback); } catch { return new URL(String(fallback || "https://localhost/")); } },
    },
  };
  return { Park, http, toAbs, sameOriginAllowed };
}

async function buildParkReader(raw, hg, bridge) {
  const { Park, http, toAbs } = bridge;
  const plugin = Object.assign({}, raw);
  plugin.http = http;
  if (!plugin.BASE && plugin.homepage) plugin.BASE = plugin.homepage;
  const base = () => plugin.BASE || (plugin.homepage ? toAbs(plugin.homepage) : "");
  const kind = String(plugin.type || plugin.mediaKind || (plugin.engine === "novel" ? "novel" : "comic")).toLowerCase();
  const mediaKind = kind === "novel" || kind === "text" ? "novel" : "comic";
  const safeCover = value => {
    const u = toAbs(typeof value === "string" ? value : (value && value.url));
    return u && /^https:/i.test(u) ? u : undefined;
  };
  const mapItem = item => ({
    id: String(item && item.id != null ? item.id : ""),
    title: String((item && item.title) || "未命名"),
    cover: safeCover(item && item.cover),
    author: item && item.author ? String(Array.isArray(item.author) ? item.author.join(", ") : item.author) : undefined,
    description: item && item.description ? String(item.description) : undefined,
    tags: Array.isArray(item && item.tags) ? item.tags.map(t => String(t.name || t)).filter(Boolean).slice(0, 40) : undefined,
    mediaKind,
  });
  const pageOf = result => {
    const items = Array.isArray(result && result.items) ? result.items.map(mapItem).filter(x => x.id) : [];
    return {
      items,
      page: Number(result && result.page) || 1,
      hasNext: !!(result && (result.hasNext !== undefined ? result.hasNext : items.length > 0)),
    };
  };
  let seq = 0;
  const call = async (fn, args, ctx) => {
    if (typeof fn !== "function") throw new hg.PluginError("UNSUPPORTED", "当前阅读源不支持此操作");
    http.invocation = String((ctx && ctx.requestId) || ++seq);
    return fn.apply(plugin, args);
  };
  if (typeof plugin.init === "function") {
    try { await call(plugin.init, [], { requestId: "init" }); }
    catch (e) { try { hg.log.warn("阅读源初始化失败：" + (e && e.message || e)); } catch { /* no-op */ } }
  }
  const feeds = Array.isArray(plugin.feeds) && plugin.feeds.length ? plugin.feeds : [{ key: "latest", label: "最新" }];
  const defaultFeed = String(plugin.defaultFeed || feeds[0].key || "latest");
  return {
    reader: {
      async list(params, ctx) {
        const p = params || {};
        const page = Math.max(1, Math.floor(Number(p.page) || 1));
        const feed = String(p.category || defaultFeed);
        if (typeof plugin.listing === "function") return pageOf(await call(plugin.listing, [{ page, feed }], ctx));
        if (typeof plugin.feed === "function") return pageOf(await call(plugin.feed, [feed, { page, options: p.options || {} }], ctx));
        throw new hg.PluginError("UNSUPPORTED", "该阅读源不提供列表");
      },
      async search(params, ctx) {
        const p = params || {};
        const keyword = String(p.keyword || "").trim();
        if (!keyword) return { items: [], page: 1, hasNext: false };
        const page = Math.max(1, Math.floor(Number(p.page) || 1));
        return pageOf(await call(plugin.search, [{ keyword, page, options: p.options || {} }], ctx));
      },
      async getCategories() {
        return { categories: feeds.map(c => ({ id: String(c.key || c.id || "latest"), label: String(c.label || c.name || "最新") })) };
      },
      async getDetail(params, ctx) {
        const id = String((params || {}).id || "").trim();
        if (!id) throw new hg.PluginError("INVALID_ARGUMENT", "作品编号为空");
        const detail = await call(plugin.detail, [id], ctx);
        const out = mapItem(Object.assign({ id }, detail || {}));
        out.chapters = Array.isArray(detail && detail.chapters)
          ? detail.chapters.map(c => ({ id: String(c.id), title: String(c.title || c.id), count: c.count }))
          : [];
        return out;
      },
      async textChapter(params, ctx) {
        const p = params || {};
        const result = await call(plugin.textChapter, [String(p.id || ""), String(p.chapterId || "_")], ctx);
        const paragraphs = Array.isArray(result && result.paragraphs)
          ? result.paragraphs.map(x => String(x)).filter(Boolean)
          : [];
        return { title: String((result && result.title) || p.chapterId || ""), paragraphs };
      },
      async chapter(params, ctx) {
        const p = params || {};
        const result = await call(plugin.chapter, [String(p.id || ""), String(p.chapterId || "_")], ctx);
        const pages = Array.isArray(result && result.pages) ? result.pages.map(item => {
          if (typeof item === "string") return { url: toAbs(item, base()) };
          if (item && item.url) {
            const u = toAbs(item.url, base());
            return { url: u, headers: item.headers ? Object.assign({}, item.headers) : undefined };
          }
          return null;
        }).filter(x => x && x.url) : [];
        return { title: result && result.title ? String(result.title) : undefined, pages };
      },
    },
  };
}
