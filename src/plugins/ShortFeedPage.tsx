import { useCallback, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { isMobile } from "../environment";
import { startManagedDownload } from "./downloadManager";
import { useStore } from "../store";
import {
  activeSource, getLinks, isAndroidHost, PAGE_MODES,
  pageCandidateUrl, parseFeed, probeMedia, proxy, refreshNative, relayBase, resolvePageUrl,
  setInteractionsNative, setItemsNative, stopNative, takeEvents, toggleMuteNative, tryNextPageUrl,
  openFavoritesNative,
  type FeedItem, type PageMode, type ShortFeedConfig, type ProbeResult,
} from "./shortfeedApi";

function safeAreaBottom(): number {
  const el = document.createElement("div");
  el.style.cssText = "position:fixed;bottom:0;left:0;height:env(safe-area-inset-bottom);visibility:hidden;pointer-events:none;";
  document.body.appendChild(el);
  const h = el.getBoundingClientRect().height;
  el.remove();
  return h;
}

type PcFav = { video: string; cover: string; title: string };
const PC_FAV_KEY = "shortfeed_pc_favs";
function readPcFavs(): PcFav[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PC_FAV_KEY) || "[]") as unknown;
    return Array.isArray(raw)
      ? raw.filter((x): x is PcFav => !!x && typeof (x as PcFav).video === "string")
      : [];
  } catch { return []; }
}
function writePcFavs(list: PcFav[]) {
  try { localStorage.setItem(PC_FAV_KEY, JSON.stringify(list)); } catch { /* 存储不可用时仅保留内存态 */ }
}

export default function ShortFeedPage({ active, onOpenSettings }: { active: boolean; onOpenSettings: () => void }) {
  const { tabIcons } = useStore();
  const tabH = tabIcons ? 50 : 40;
  const bottomInset = isMobile ? tabH + safeAreaBottom() : 0;
  /** 底部菜单栏按设备像素比换算成物理像素，供 Android 覆盖层精确避让。 */
  const bottomInsetPx = (): number => {
    if (!isMobile) return 0;
    const dpr = window.devicePixelRatio || 1;
    const nav = document.querySelector(".hg-tabbar");
    const cssH = nav ? Math.max(0, window.innerHeight - nav.getBoundingClientRect().top) : bottomInset;
    return Math.ceil(cssH * dpr);
  };

  const [config, setConfig] = useState<ShortFeedConfig | null>(null);
  const [items, setItems] = useState<FeedItem[]>([]);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [progress, setProgress] = useState({ current: 0, duration: 0 });
  const [likes, setLikes] = useState<Record<string, boolean>>({});
  const [favs, setFavs] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(readPcFavs().map((it) => [it.video + "|" + it.title, true])));
  const [pcFavs, setPcFavs] = useState<PcFav[]>(() => (isAndroidHost ? [] : readPcFavs()));
  const [showFavs, setShowFavs] = useState(false);
  const [paused, setPaused] = useState(false);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [toast, setToast] = useState("");
  const [downloading, setDownloading] = useState<Record<string, boolean>>({});
  const [playError, setPlayError] = useState("");
  const [needTap, setNeedTap] = useState(false);
  const hlsRef = useRef<Hls | null>(null);
  const relayBaseRef = useRef("");
  const toastTimerRef = useRef<number | null>(null);
  const rateRef = useRef(1);
  const lastWheelRef = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);

  const configRef = useRef<ShortFeedConfig | null>(null);
  const itemsRef = useRef<FeedItem[]>([]);
  const indexRef = useRef(0);
  const nextUrlRef = useRef("");
  const loadingNextRef = useRef(false);
  const likesRef = useRef<Record<string, boolean>>({});
  const favsRef = useRef<Record<string, boolean>>({});
  const mutedRef = useRef(muted);
  const activeRef = useRef(active);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const handlersRef = useRef({ step: (_delta: number) => {}, load: (_append?: boolean, _shuffle?: boolean) => Promise.resolve(), nextPage: () => Promise.resolve() });
  const pageNoRef = useRef(1);
  const requestedPagesRef = useRef<Set<string>>(new Set());
  const autoPageStopRef = useRef(false);
  const pageModeRef = useRef<PageMode | null>(null);
  const lastUrlRef = useRef("");
  const openFavRef = useRef(false);
  activeRef.current = active;
  likesRef.current = likes;
  favsRef.current = favs;
  mutedRef.current = muted;
  rateRef.current = rate;

  const current = items[index] || null;
  const currentKey = current ? current.video + "|" + current.title : "";
  const source = config ? activeSource(config) : null;
  const liked = !!likes[currentKey];
  const favorited = !!favs[currentKey];

  const maybeLoadNext = useCallback(async (force = false) => {
    // Android 上由原生视频池统一续流，避免前端分页覆盖原生随机池。
    if (isAndroidHost) return;
    if (loadingNextRef.current || (!force && autoPageStopRef.current)) return;
    const src = configRef.current ? activeSource(configRef.current) : null;
    if (!src) return;
    const nextPage = pageNoRef.current + 1;
    const pageSize = itemsRef.current.length || 25;
    const candidates: string[] = [];
    if (/\{\{?page\}?\}/i.test(src.url)) candidates.push(resolvePageUrl(src.url, nextPage));
    if (nextUrlRef.current) candidates.push(nextUrlRef.current);
    if (pageModeRef.current) {
      candidates.push(pageCandidateUrl(src.url, nextPage, pageModeRef.current, pageSize));
    } else {
      for (const m of PAGE_MODES) candidates.push(pageCandidateUrl(src.url, nextPage, m, pageSize));
    }
    const unique = [...new Set(candidates.filter(Boolean))].filter(u => force || !requestedPagesRef.current.has(u));
    if (!unique.length) { autoPageStopRef.current = true; return; }
    loadingNextRef.current = true;
    try {
      let loaded = false;
      for (const url of unique) {
        requestedPagesRef.current.add(url);
        try {
          const res = await proxy({ url, method: src.method || "GET", headers: src.headers || {} });
          if (!res.ok) continue;
          const parsed = parseFeed(res.body, src.maps, url);
          const seen = new Set(itemsRef.current.map((x) => x.video));
          const added = parsed.items.filter((x) => !seen.has(x.video));
          if (!added.length) continue;
          const oldLen = itemsRef.current.length;
          itemsRef.current = itemsRef.current.concat(added);
          setItems(itemsRef.current);
          nextUrlRef.current = parsed.nextUrl;
          pageModeRef.current = pageModeRef.current
            || (PAGE_MODES.find(m => pageCandidateUrl(src.url, nextPage, m, pageSize) === url) ?? null);
          if (force) indexRef.current = oldLen;
          setIndex(indexRef.current);
          if (isAndroidHost) {
            const it = itemsRef.current[indexRef.current];
            const label = (it && typeof it.raw?.domain === "string")
              ? `线路 ${it.raw.domain}`
              : (force && added.length ? `已加载第 ${nextPage} 页 · 共 ${itemsRef.current.length} 条` : (src.name || "上下滑动切换视频"));
            await setItemsNative({
              items: itemsRef.current,
              index: indexRef.current,
              bottomInset: bottomInsetPx(),
              source: label,
            });
          }
          loaded = true;
          break;
        } catch { /* 试下一个分页候选 */ }
      }
      pageNoRef.current = nextPage;
      autoPageStopRef.current = !loaded && !force;
      if (!loaded && force && isAndroidHost) {
        const srcLabel = src.name || "当前链接";
        await setItemsNative({
          items: itemsRef.current,
          index: indexRef.current,
          bottomInset: bottomInsetPx(),
          source: `${srcLabel} · 没有更多了，点「换一批」重拉`,
        });
      }
    } finally { loadingNextRef.current = false; }
  }, [tabH]);

  const destroyHls = () => {
    if (hlsRef.current) {
      try { hlsRef.current.destroy(); } catch { /* ignore */ }
      hlsRef.current = null;
    }
  };

  /** 桌面端视频地址经本地中继转发，附带当前源的自定义请求头。 */
  const toPlayUrl = (raw: string): string => {
    const base = relayBaseRef.current;
    if (!base) return raw;
    const src = configRef.current ? activeSource(configRef.current) : null;
    const headerJson = JSON.stringify(src?.headers || {});
    return `${base}/relay?u=${encodeURIComponent(raw)}&h=${encodeURIComponent(headerJson)}`;
  };

  const diagnose = (raw: string, baseMsg: string) => {
    setPlayError(baseMsg + "\n正在诊断源地址…");
    const src = configRef.current ? activeSource(configRef.current) : null;
    void probeMedia(raw, src?.headers || {}).then((info: ProbeResult | null) => {
      if (!info) { setPlayError(baseMsg); return; }
      const detail = info.ok
        ? `源地址探测：HTTP ${info.status} 可达${info.contentType ? " · " + info.contentType : ""}${info.contentRange ? " · " + info.contentRange : ""}`
        : `源地址探测：HTTP ${info.status || "-"} 不可达${info.error ? " · " + info.error : ""}`;
      setPlayError(`${baseMsg}\n${detail}\n地址：${info.finalUrl || raw}`);
    }).catch(() => setPlayError(baseMsg));
  };

  const tryPlay = () => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = mutedRef.current;
    el.defaultMuted = mutedRef.current;
    el.playbackRate = rateRef.current;
    const p = el.play();
    if (p && typeof p.then === "function") {
      p.then(() => { setPaused(false); setNeedTap(false); }).catch((e: unknown) => {
        const err = e as { name?: string; message?: string };
        const name = err?.name || "";
        if (name === "NotAllowedError") {
          setPaused(true);
          setNeedTap(true);
        } else if (name !== "AbortError") {
          setPaused(true);
          setPlayError("播放被阻止：" + String(err?.message || name || e));
        }
      });
    }
  };

  const applyPlayback = (raw: string) => {
    destroyHls();
    setPlayError("");
    setNeedTap(false);
    if (!raw) return;
    const el = videoRef.current;
    if (!el) return;
    try { el.setAttribute("referrerpolicy", "no-referrer"); } catch { /* ignore */ }
    const playSrc = toPlayUrl(raw);
    const isHlsUrl = /\.m3u8(?:$|[?#])/i.test(raw) || /[?&](?:m3u8|format=hls|type=hls)/i.test(raw);
    if (isHlsUrl) {
      if (Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true, lowLatencyMode: false });
        hlsRef.current = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => tryPlay());
        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (data.fatal) {
            setPaused(true);
            diagnose(raw, `HLS 播放失败：${data.details || "未知错误"}`);
          }
        });
        hls.loadSource(playSrc);
        hls.attachMedia(el);
        return;
      }
      if (!el.canPlayType("application/vnd.apple.mpegurl")) {
        setPaused(true);
        diagnose(raw, "播放失败：当前播放内核不支持 HLS 格式");
        return;
      }
    }
    el.src = playSrc;
    el.load();
    tryPlay();
  };

  const retryPlayback = () => {
    const it = itemsRef.current[indexRef.current];
    if (!it) return;
    setPlayError("");
    applyPlayback(it.video);
  };

  const playCurrent = useCallback(async () => {
    const list = itemsRef.current, i = indexRef.current;
    const it = list[i];
    if (!it) return;
    const src = configRef.current ? activeSource(configRef.current) : null;
    const label = typeof it.raw?.domain === "string" ? `线路 ${it.raw.domain}` : (src?.name || "上下滑动切换视频");
    const key = it.video + "|" + it.title;
    setError("");
    setPlaying(true);
    if (isAndroidHost) {
      await setInteractionsNative(!!likesRef.current[key], !!favsRef.current[key]);
      await setItemsNative({
        items: list,
        index: i,
        bottomInset: bottomInsetPx(),
        source: label,
      });
    } else {
      if (!relayBaseRef.current) {
        try { relayBaseRef.current = await relayBase(); } catch { /* 中继不可用时退回直连 */ }
      }
      applyPlayback(it.video);
    }
    if (!isAndroidHost && list.length - i <= 2) void maybeLoadNext();
  }, [maybeLoadNext, tabH]);

  const loadFeed = useCallback(async (append = false, shuffle = false) => {
    // 每次拉取都从原生读取最新保存的后台链接配置，避免设置页改完后仍使用启动时的旧地址。
    try {
      const latest = await getLinks();
      configRef.current = latest;
      setConfig(latest);
    } catch { /* 读取失败时沿用内存中的配置 */ }
    const src = configRef.current ? activeSource(configRef.current) : null;
    if (!src) {
      setError("没有启用的链接，请到「我的 → 短视频链接后台」新增或启用一条。");
      setPlaying(false);
      await stopNative();
      return;
    }
    if (!append) {
      if (lastUrlRef.current && lastUrlRef.current !== src.url) {
        pageModeRef.current = null;
        nextUrlRef.current = "";
      }
      lastUrlRef.current = src.url;
      pageNoRef.current = 1;
      autoPageStopRef.current = false;
      requestedPagesRef.current.clear();
    }
    const requestUrl = append
      ? (nextUrlRef.current || tryNextPageUrl(src.url, pageNoRef.current) || resolvePageUrl(src.url, pageNoRef.current + 1))
      : resolvePageUrl(src.url, 1);
    if (!requestUrl) {
      setError("链接为空，请到「我的 → 短视频链接后台」配置。");
      setPlaying(false);
      await stopNative();
      return;
    }
    requestedPagesRef.current.add(requestUrl);
    setError("");
    try {
      const res = await proxy({ url: requestUrl, method: src.method || "GET", headers: src.headers || {} });
      if (!res.ok) {
        const blocked = /Just a moment|cf-chl|challenge-platform|__cf_chl|Attention Required/i.test(res.body || "");
        setError(blocked
          ? `当前链接：${src.name} · ${requestUrl}\nHTTP ${res.status || "-"} · 源站要求人机验证（Cloudflare）。未能自动通过，请重试一次，应用会弹出验证窗口，完成点选/滑块后会自动继续。\n若仍失败，可在「我的 → 短视频链接后台」更换片源或检查网络。`
          : `当前链接：${src.name} · ${requestUrl}\nHTTP ${res.status || "-"} · ${res.error || ""}\n${(res.body || "").slice(0, 600)}`);
        setPlaying(false);
        await stopNative();
        return;
      }
      const parsed = parseFeed(res.body, src.maps, requestUrl);
      if (!parsed.items.length && !append) {
        const challenge = /Just a moment|cf-chl|challenge-platform|__cf_chl|Attention Required/i.test(res.body || "");
        setError(challenge
          ? `当前链接：${src.name} · ${src.url}\n源站要求人机验证（Cloudflare）。未能自动通过，请重试一次，应用会弹出验证窗口，完成点选/滑块后会自动继续。\n若仍失败，可在「我的 → 短视频链接后台」更换片源或检查网络。`
          : `当前链接：${src.name} · ${src.url}\n响应中未解析出视频地址。\n可到「我的 → 短视频链接后台」点「测试」查看解析条数与响应，再调整字段映射。\n响应预览：${res.body.slice(0, 400)}`);
        setPlaying(false);
        await stopNative();
        return;
      }
      if (append) {
        const seen = new Set(itemsRef.current.map((x) => x.video));
        const added = parsed.items.filter((x) => !seen.has(x.video));
        if (added.length) {
          itemsRef.current = itemsRef.current.concat(added);
          setItems(itemsRef.current);
        }
        nextUrlRef.current = parsed.nextUrl;
      } else {
        itemsRef.current = parsed.items;
        const start = shuffle && parsed.items.length > 1
          ? Math.floor(Math.random() * parsed.items.length) : 0;
        indexRef.current = start;
        nextUrlRef.current = parsed.nextUrl;
        setItems(parsed.items);
        setIndex(start);
        await playCurrent();
      }
    } catch (e) {
      setError("请求异常：" + String(e));
      setPlaying(false);
      await stopNative();
    }
  }, [playCurrent]);

  const step = useCallback((delta: number) => {
    const n = itemsRef.current.length;
    if (!n) return;
    indexRef.current = (indexRef.current + delta + n) % n;
    setIndex(indexRef.current);
    // Android 上原生已直接切播放，JS 仅同步索引，避免重复起播。
    if (!isAndroidHost) void playCurrent();
  }, [playCurrent]);

  handlersRef.current.step = step;
  handlersRef.current.load = loadFeed;
  handlersRef.current.nextPage = () => maybeLoadNext(true);

  useEffect(() => {
    let disposed = false;
    void getLinks().then((cfg) => {
      if (!disposed) { configRef.current = cfg; setConfig(cfg); }
    }).catch(() => {});
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    const onOpenFavorites = () => { openFavRef.current = true; };
    window.addEventListener("shortfeed-open-favorites", onOpenFavorites);
    return () => window.removeEventListener("shortfeed-open-favorites", onOpenFavorites);
  }, []);

  useEffect(() => {
    if (!isAndroidHost) return;
    let disposed = false;
    let busy = false;
    const dispatch = (event: string, raw: unknown) => {
      let obj = raw;
      if (typeof obj === "string") { try { obj = JSON.parse(obj); } catch { obj = {}; } }
      const p = (obj && typeof obj === "object" ? obj : {}) as Record<string, unknown>;
      if (event === "index") {
        const n = itemsRef.current.length;
        const i = Number(p.index);
        if (n > 0 && Number.isInteger(i) && i >= 0 && i < n) {
          indexRef.current = i;
          setIndex(i);
        }
      }
      else if (event === "step") handlersRef.current.step(Number(p.delta) || 1);
      else if (event === "reload") void handlersRef.current.load(false, true);
      else if (event === "nextpage") void handlersRef.current.nextPage();
      else if (event === "nativeitems") {
        if (typeof p.items === "string") {
          try {
            const arr = JSON.parse(p.items) as FeedItem[];
            if (Array.isArray(arr) && arr.length) {
              itemsRef.current = arr;
              setItems(arr);
              if (indexRef.current >= arr.length) indexRef.current = 0;
              setIndex(indexRef.current);
              lastUrlRef.current = configRef.current ? activeSource(configRef.current)?.url || "" : "";
            }
          } catch { /* ignore malformed native items */ }
        }
      }
      else if (event === "stopped") setPlaying(false);
      else if (event === "ready") setPlaying(true);
      else if (event === "error") { setError("播放失败：" + String(p.message || "未知错误")); setPlaying(false); }
      else if (event === "mute") setMuted(!!p.muted);
      else if (event === "playstate") setPlaying(!!p.playing);
      else if (event === "like" || event === "fav") {
        const it = itemsRef.current[indexRef.current];
        const key = it ? it.video + "|" + it.title : "";
        if (!key) return;
        if (event === "like") {
          const liked = !!p.liked;
          setLikes(prev => ({ ...prev, [key]: liked }));
          void setInteractionsNative(liked, !!favsRef.current[key]);
        } else {
          const favorited = !!p.favorited;
          setFavs(prev => ({ ...prev, [key]: favorited }));
          void setInteractionsNative(!!likesRef.current[key], favorited);
        }
      } else if (event === "progress") {
        setProgress({ current: Number(p.current) || 0, duration: Number(p.duration) || 0 });
      }
    };
    const timer = window.setInterval(() => {
      if (disposed || busy) return;
      busy = true;
      void takeEvents().then((batch) => {
        if (disposed) return;
        for (const item of batch) dispatch(item.event, item.payload);
      }).finally(() => { busy = false; });
    }, 120);
    return () => { disposed = true; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (!active) {
      if (isAndroidHost) {
        void stopNative();
        setPlaying(false);
      } else {
        videoRef.current?.pause();
      }
      return;
    }
    // 用户主动切入「短视频」栏目时重新读取后台配置；Android 上由原生汇集多页池并随机起播，
    // 保证每次打开视频都不同。冷启动仍停留在首页，不请求任何外部链接。
    void (async () => {
      try {
        const latest = await getLinks();
        const changed = JSON.stringify(latest) !== JSON.stringify(configRef.current);
        configRef.current = latest;
        setConfig(latest);
        if (isAndroidHost) {
          if (openFavRef.current) {
            openFavRef.current = false;
            await openFavoritesNative(bottomInsetPx(), true);
          } else {
            await refreshNative(bottomInsetPx());
          }
          return;
        }
        if (openFavRef.current) {
          openFavRef.current = false;
          setPcFavs(readPcFavs());
          setShowFavs(true);
        }
        if (changed) {
          itemsRef.current = [];
          indexRef.current = 0;
          setItems([]);
          setIndex(0);
          await loadFeed(false);
        } else if (itemsRef.current.length) {
          await playCurrent();
        } else if (activeSource(latest)) {
          await loadFeed(false);
        }
      } catch {
        // Android 侧错误由原生覆盖层提示；桌面端保持原列表
        if (!isAndroidHost && itemsRef.current.length) void playCurrent();
      }
    })();
  }, [active, loadFeed, playCurrent]);

  useEffect(() => {
    if (isAndroidHost) return;
    const onKey = (e: KeyboardEvent) => {
      if (!activeRef.current) return;
      if (e.key === "ArrowDown") step(1);
      if (e.key === "ArrowUp") step(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  const toggleLike = async () => {
    if (!currentKey) return;
    setLikes(prev => ({ ...prev, [currentKey]: !liked }));
    await setInteractionsNative(!liked, favorited);
  };
  const toggleFav = async () => {
    if (!currentKey) return;
    const next = !favorited;
    setFavs(prev => ({ ...prev, [currentKey]: next }));
    if (!isAndroidHost) {
      // 桌面端没有原生收藏库：用本地存储保存收藏列表，收藏面板可直接回看。
      setPcFavs(prev => {
        const rest = prev.filter(x => x.video + "|" + x.title !== currentKey);
        const list = next && current ? [...rest, { video: current.video, cover: current.cover, title: current.title }] : rest;
        writePcFavs(list);
        return list;
      });
      return;
    }
    await setInteractionsNative(liked, next);
  };
  const togglePlay = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) { tryPlay(); }
    else { el.pause(); setPaused(true); }
  };
  const toggleRate = () => {
    const next = rate === 1 ? 2 : 1;
    setRate(next);
    if (videoRef.current) videoRef.current.playbackRate = next;
  };
  const toggleFullscreen = () => {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  };
  const seekTo = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = videoRef.current;
    if (!el || !Number.isFinite(el.duration) || !el.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    el.currentTime = ratio * el.duration;
    setProgress({ current: el.currentTime, duration: el.duration });
  };
  const playFav = (fav: PcFav) => {
    const list = pcFavs.map(x => ({ video: x.video, cover: x.cover, title: x.title, raw: {} as Record<string, unknown> }));
    itemsRef.current = list;
    setItems(list);
    const at = list.findIndex(x => x.video === fav.video && x.title === fav.title);
    indexRef.current = at < 0 ? 0 : at;
    setIndex(indexRef.current);
    setShowFavs(false);
    void playCurrent();
  };
  const toggleMute = async () => {
    if (isAndroidHost) {
      setMuted(await toggleMuteNative());
      return;
    }
    const next = !muted;
    setMuted(next);
    if (videoRef.current) videoRef.current.muted = next;
  };

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(""), 4200);
  };
  const downloadItem = async (item: { video: string; title?: string }) => {
    if (isAndroidHost || !item?.video) return;
    if (downloading[item.video]) return;
    const label = item.title || "短视频";
    const src = configRef.current ? activeSource(configRef.current) : null;
    setDownloading(prev => ({ ...prev, [item.video]: true }));
    try {
      await startManagedDownload(item.video, label, src?.headers || {}, label);
      showToast(`已开始下载：${label}（右上角可查看进度 / 暂停 / 改目录）`);
    } catch (e) {
      showToast("下载失败：" + String(e));
    } finally {
      setDownloading(prev => { const next = { ...prev }; delete next[item.video]; return next; });
    }
  };

  useEffect(() => {
    const sync = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      destroyHls();
    };
  }, []);

  let touchY: number | null = null;
  const pct = progress.duration ? Math.min(100, progress.current / progress.duration * 100) : 0;

  return <div ref={stageRef} className="absolute inset-0 bg-black flex flex-col select-none"
    style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0, paddingBottom: bottomInset }}
    onWheel={(e) => {
      if (isAndroidHost) return;
      const now = Date.now();
      if (now - lastWheelRef.current < 420 || Math.abs(e.deltaY) < 4) return;
      lastWheelRef.current = now;
      step(e.deltaY > 0 ? 1 : -1);
    }}
    onTouchStart={(e) => { if (!isAndroidHost) touchY = e.touches[0].clientY; }}
    onTouchEnd={(e) => {
      if (isAndroidHost || touchY == null) return;
      const dy = touchY - e.changedTouches[0].clientY;
      if (Math.abs(dy) > 50) step(dy > 0 ? 1 : -1);
      touchY = null;
    }}>
    {!isAndroidHost && <div className="flex items-center justify-between px-3 py-2 shrink-0" style={{ background: "#14141a" }}>
      <span className="text-[12px] truncate" style={{ color: "#9ca3af" }}>{source ? `当前链接：${source.name} · ${source.url}` : "未选择启用链接"}</span>
      <span className="flex items-center gap-2 shrink-0">
        <button onClick={() => { setPcFavs(readPcFavs()); setShowFavs(true); }} className="px-3 py-1 rounded-lg text-[12px] text-white" style={{ background: "#374151" }}>★ 收藏 {pcFavs.length}</button>
        <button onClick={() => void loadFeed(false, true)} className="px-3 py-1 rounded-lg text-[12px] text-white" style={{ background: "#6d28d9" }}>换一批</button>
      </span>
    </div>}
    <div className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden">
      {!isAndroidHost && toast && <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 max-w-[80%] px-4 py-2 rounded-lg text-[12px] text-white break-all" style={{ background: "rgba(17,24,39,.92)", border: "1px solid #374151" }}>{toast}</div>}
      {!isAndroidHost && <video ref={videoRef} playsInline preload="auto" muted={muted}
        className="w-full h-full object-contain bg-black cursor-pointer"
        onClick={togglePlay}
        onPlaying={() => { setPlaying(true); setPaused(false); setNeedTap(false); setPlayError(""); }}
        onPause={() => setPaused(true)}
        onError={(e) => {
          const el = e.currentTarget;
          const code = el.error?.code;
          const names: Record<number, string> = { 1: "加载被中止", 2: "网络错误", 3: "解码失败（格式不支持）", 4: "视频地址不可用或格式不支持" };
          const msg = `播放失败：${names[code || 0] || "未知错误"}（错误码 ${code ?? "-"}）`;
          const it = itemsRef.current[indexRef.current];
          setPaused(true);
          if (it?.video) diagnose(it.video, msg);
          else setPlayError(msg);
        }}
        onTimeUpdate={(e) => setProgress({ current: e.currentTarget.currentTime, duration: e.currentTarget.duration || 0 })}
        onLoadedMetadata={(e) => setProgress(prev => ({ ...prev, duration: e.currentTarget.duration || 0 }))}
        onEnded={() => step(1)} />}
      {!isAndroidHost && paused && !error && !playError && (playing || needTap) && <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
        <span className="px-5 py-3 rounded-full text-[15px] text-white" style={{ background: "rgba(0,0,0,.55)" }}>{needTap ? "点击画面开始播放" : "已暂停 · 点击画面继续"}</span>
      </div>}
      {!isAndroidHost && playError && !error && <div className="absolute inset-0 z-20 flex flex-col items-center justify-center text-center px-6" style={{ background: "rgba(13,13,16,.86)", color: "#e5e7eb" }}>
        <div className="text-[15px] font-semibold mb-2" style={{ color: "#fca5a5" }}>无法播放该视频</div>
        <pre className="text-[11px] text-left max-w-[82%] max-h-[42vh] overflow-auto whitespace-pre-wrap break-all mb-4" style={{ color: "#d1d5db" }}>{playError}</pre>
        <div className="flex gap-2">
          <button onClick={retryPlayback} className="px-4 py-2 rounded-lg text-[13px] text-white" style={{ background: "#6d28d9" }}>重试播放</button>
          {current && <button onClick={() => void downloadItem(current)} className="px-4 py-2 rounded-lg text-[13px] text-white" style={{ background: "#374151" }}>直接下载</button>}
          <button onClick={() => void loadFeed(false, true)} className="px-4 py-2 rounded-lg text-[13px] text-white" style={{ border: "1px solid #4b5563" }}>换一批</button>
        </div>
      </div>}
      {!playing && !error && <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6" style={{ background: "rgba(13,13,16,.88)", color: "#e5e7eb" }}>
        <div className="text-[17px] font-semibold mb-2">准备就绪</div>
        <p className="text-[13px] leading-relaxed mb-4" style={{ color: "#9ca3af" }}>点击「重新拉取」加载当前链接，或到「我的 → 短视频链接后台」配置。</p>
        <button onClick={() => void loadFeed(false)} className="px-4 py-2 rounded-lg text-[13px] text-white" style={{ background: "#6d28d9" }}>重新拉取</button>
      </div>}
      {error && <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6" style={{ background: "rgba(13,13,16,.9)", color: "#e5e7eb" }}>
        <div className="text-[15px] font-semibold mb-2" style={{ color: "#fca5a5" }}>加载失败</div>
        <pre className="text-[11px] text-left max-w-full max-h-[45vh] overflow-auto whitespace-pre-wrap break-all mb-4" style={{ color: "#d1d5db" }}>{error}</pre>
        <div className="flex gap-2">
          <button onClick={() => void loadFeed(false)} className="px-4 py-2 rounded-lg text-[13px] text-white" style={{ background: "#6d28d9" }}>重试</button>
          <button onClick={onOpenSettings} className="px-4 py-2 rounded-lg text-[12px] text-white" style={{ border: "1px solid #4b5563" }}>设置链接</button>
        </div>
      </div>}
      {!isAndroidHost && showFavs && <div className="absolute inset-0 overflow-auto px-4 py-4" style={{ background: "rgba(10,10,14,.94)", color: "#e5e7eb" }}>
        <div className="flex items-center justify-between mb-3">
          <strong className="text-[15px]">已收藏 · {pcFavs.length} 条</strong>
          <button onClick={() => setShowFavs(false)} className="px-3 py-1 rounded-lg text-[12px] text-white" style={{ background: "#374151" }}>关闭</button>
        </div>
        {!pcFavs.length && <p className="text-[13px]" style={{ color: "#9ca3af" }}>还没有收藏视频，播放时点右侧 ★ 即可收藏。</p>}
        <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill,minmax(240px,1fr))" }}>
          {pcFavs.map((fav) => <div key={fav.video + "|" + fav.title} className="flex items-center gap-2 rounded-lg overflow-hidden" style={{ background: "#1c1c24", border: "1px solid #2f2f3a" }}>
            <button onClick={() => playFav(fav)} className="flex items-center gap-2 text-left flex-1 min-w-0 pressable">
              {fav.cover ? <img src={fav.cover} alt="" className="w-[54px] h-[72px] object-cover shrink-0" /> : <span className="w-[54px] h-[72px] grid place-items-center text-[11px] shrink-0" style={{ background: "#26262f", color: "#9ca3af" }}>无封面</span>}
              <span className="text-[12px] leading-snug pr-2 break-all">{fav.title || "未命名视频"}</span>
            </button>
            <button onClick={() => void downloadItem(fav)} aria-label="下载该视频" title="下载到电脑「下载」文件夹" className="w-9 h-9 rounded-full shrink-0 mr-2 text-[15px] text-white" style={{ background: downloading[fav.video] ? "#2563eb" : "#374151" }}>{downloading[fav.video] ? "…" : "⬇"}</button>
          </div>)}
        </div>
      </div>}
      {!isAndroidHost && current && <>
        <div className="absolute right-3 bottom-24 flex flex-col gap-3">
          <button onClick={() => void downloadItem(current)} aria-label="下载" title="下载到电脑「下载」文件夹" className="w-11 h-11 rounded-full text-[18px] text-white" style={{ background: downloading[current.video] ? "#2563eb" : "rgba(255,255,255,.16)" }}>{downloading[current.video] ? "…" : "⬇"}</button>
          <button onClick={() => void toggleFav()} aria-label="收藏" title="收藏" className="w-11 h-11 rounded-full text-[18px] text-white" style={{ background: favorited ? "#f59e0b" : "rgba(255,255,255,.16)" }}>★</button>
          <button onClick={toggleRate} aria-label="倍速" className="w-11 h-11 rounded-full text-[13px] font-bold text-white" style={{ background: rate === 2 ? "#2563eb" : "rgba(255,255,255,.16)" }}>{rate}×</button>
          <button onClick={toggleFullscreen} aria-label="全屏" className="w-11 h-11 rounded-full text-[16px] text-white" style={{ background: "rgba(255,255,255,.16)" }}>{fullscreen ? "⤡" : "⛶"}</button>
          <button onClick={() => void toggleMute()} className="w-11 h-11 rounded-full text-[18px] text-white" style={{ background: "rgba(255,255,255,.16)" }}>{muted ? "🔇" : "🔊"}</button>
        </div>
        <div className="absolute left-3 right-20 bottom-6 text-white">
          <div className="text-[14px] font-semibold truncate">{current.title}</div>
          <div className="h-[6px] rounded mt-3 cursor-pointer" onClick={seekTo} title="点击跳转进度" style={{ background: "rgba(255,255,255,.25)" }}>
            <div style={{ width: `${pct}%`, height: "100%", background: "#fff", borderRadius: 3 }} />
          </div>
          <div className="text-[11px] mt-1" style={{ color: "#cbd5e1" }}>{progress.current.toFixed(0)}s / {progress.duration ? progress.duration.toFixed(0) : "--"}s · {index + 1}/{items.length || 0}</div>
        </div>
        <div className="absolute bottom-2 inset-x-0 flex justify-center gap-3">
          <button onClick={() => step(-1)} className="px-4 py-1 rounded-full text-[12px] text-white" style={{ background: "rgba(0,0,0,.4)", border: "1px solid rgba(255,255,255,.25)" }}>▲ 上一条</button>
          <button onClick={() => step(1)} className="px-4 py-1 rounded-full text-[12px] text-white" style={{ background: "rgba(0,0,0,.4)", border: "1px solid rgba(255,255,255,.25)" }}>▼ 下一条</button>
        </div>
      </>}
    </div>
  </div>;
}
