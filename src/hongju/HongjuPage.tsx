/** 底部「红剧」栏目：红果短剧的随心看、搜索、收藏与账号登录。 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { IBack, IChevR, IHeart, IHeartF, IInfo, IList, INext, IPauseF, IPlayF, IRefresh, ISearch, ISettings, IStarsF, IVol, IVolMute } from "../icons";
import { setMobileOrientation } from "../orientation";
import { registerBackHandler } from "../back";
import { useStore } from "../store";
import * as hj from "./client";
import "./hongju.css";

type Section = "feed" | "search" | "favorites" | "account";

const HOT_KEYWORDS = ["总裁", "重生", "穿越", "复仇", "甜宠", "战神", "逆袭", "赘婿"];

function message(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

function mergeUnique(prev: hj.HongjuSeries[], next: hj.HongjuSeries[]): hj.HongjuSeries[] {
  if (!prev.length) return next;
  const seen = new Set(prev.map(item => item.id));
  const out = prev.slice();
  for (const item of next) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

/** 弹幕偏好：开关、字号(px)、不透明度、速度倍率、显示区域（占画面高度比例），保存在本机。 */
interface DanmakuPrefs {
  enabled: boolean;
  size: number;
  opacity: number;
  speed: number;
  area: number;
}

const DANMAKU_KEY = "hj.danmaku.v1";
const DANMAKU_DEFAULT: DanmakuPrefs = { enabled: true, size: 16, opacity: 0.92, speed: 1, area: 0.5 };

function loadDanmakuPrefs(): DanmakuPrefs {
  try {
    const raw = window.localStorage.getItem(DANMAKU_KEY);
    if (!raw) return { ...DANMAKU_DEFAULT };
    const saved = JSON.parse(raw) as Partial<DanmakuPrefs>;
    const num = (value: unknown, lo: number, hi: number, fallback: number) =>
      typeof value === "number" && Number.isFinite(value) ? Math.max(lo, Math.min(hi, value)) : fallback;
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : DANMAKU_DEFAULT.enabled,
      size: Math.round(num(saved.size, 12, 26, DANMAKU_DEFAULT.size)),
      opacity: num(saved.opacity, 0.2, 1, DANMAKU_DEFAULT.opacity),
      speed: num(saved.speed, 0.5, 2, DANMAKU_DEFAULT.speed),
      area: num(saved.area, 0.25, 1, DANMAKU_DEFAULT.area),
    };
  } catch {
    return { ...DANMAKU_DEFAULT };
  }
}

/** 一条正在飘过的弹幕。 */
interface ActiveDanmaku {
  key: string;
  text: string;
  top: number;
  duration: number;
  width: number;
}

function Cover({ cover, title, className }: { cover: string; title: string; className?: string }) {
  const [broken, setBroken] = useState(false);
  const src = hj.coverSrc(cover);
  if (!src || broken) return <span className={`hj-cover-ph ${className || ""}`}>{(title || "剧").slice(0, 1)}</span>;
  return <img className={className} loading="lazy" src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
}

function SeriesCard({ series, onOpen }: { series: hj.HongjuSeries; onOpen: (id: string) => void }) {
  return (
    <button className="hj-card" onClick={() => onOpen(series.id)} title={series.title}>
      <div className="hj-poster">
        <Cover cover={series.cover} title={series.title} className="hj-poster-img" />
        {series.badge ? <span className="hj-badge">{series.badge}</span> : null}
        <span className="hj-poster-play"><IPlayF size={16} /></span>
      </div>
      <div className="hj-card-title">{series.title}</div>
      <div className="hj-card-sub">{series.tags || series.description || "\u00a0"}</div>
    </button>
  );
}

function PaneError({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <div className="hj-error" role="alert">
      <span>{text}</span>
      {onRetry ? <button className="hj-btn ghost" onClick={onRetry}>重试</button> : null}
    </div>
  );
}

interface ResolvedEntry {
  status: "loading" | "ready" | "error";
  detail?: hj.HongjuDetail;
  episodeId?: string;
  src?: string;
  quality?: string;
  error?: string;
}

/** 随心看：全屏竖滑短视频流（上滑下一部 / 下滑回看 / 轻点暂停），对齐 duanjuya 手机端展示方式。 */
function FeedExperience({ active, favoriteIds, onToggleFavorite, onSearch, onFavorites, onAccount, onExit }: {
  active: boolean;
  favoriteIds: Set<string>;
  onToggleFavorite: (series: hj.HongjuSeries) => void | Promise<void>;
  onSearch: () => void;
  onFavorites: () => void;
  onAccount: () => void;
  onExit: () => void;
}) {
  const [items, setItems] = useState<hj.HongjuSeries[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [started, setStarted] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [atEnd, setAtEnd] = useState(false);
  const [resolved, setResolved] = useState<Record<string, ResolvedEntry>>({});
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const [videoError, setVideoError] = useState("");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [related, setRelated] = useState<{ forId: string; status: "idle" | "loading" | "ready" | "error"; items: hj.HongjuRelated[]; error?: string }>({ forId: "", status: "idle", items: [] });
  const relatedRef = useRef(related);
  relatedRef.current = related;
  const relatedSeq = useRef(0);
  const [player, setPlayer] = useState<{ detail: hj.HongjuDetail; index: number } | null>(null);
  const [notice, setNotice] = useState("");

  const busyRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const hasMoreRef = useRef(true);
  const exhaustedRef = useRef(false);
  const pageRef = useRef(0);
  const seq = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef(0);
  const activeIdRef = useRef("");
  const resolvedRef = useRef<Record<string, ResolvedEntry>>({});
  const detailCache = useRef(new Map<string, Promise<hj.HongjuDetail>>());
  const videos = useRef(new Map<string, HTMLVideoElement>());
  const inflight = useRef(new Set<string>());
  const noticeTimer = useRef<number | undefined>(undefined);

  const flash = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 2400);
  }, []);
  useEffect(() => () => { if (noticeTimer.current) window.clearTimeout(noticeTimer.current); }, []);

  /**
   * 随心看推荐：与短剧吖手机端「推荐 · 随心看」同一规则 ——
   * 走官方推荐流（按 session_id + offset + 已看去重逐批续拉），冷启动接着上次的游标继续刷，
   * 只有「再刷一轮」才 reset 重新开一轮，不再从分类页随机抽页。
   */
  const load = useCallback(async (mode: "initial" | "reset" | "more" = "initial") => {
    const append = mode === "more";
    if (append && (busyRef.current || !hasMoreRef.current || exhaustedRef.current)) return;
    const ticket = append ? seq.current : ++seq.current;
    busyRef.current = true;
    if (!append) { setLoading(true); setError(""); } else setLoadingMore(true);
    try {
      const reset = mode === "reset";
      let data = await hj.hongjuFeed(1, reset);
      // 首次进入时若上一轮游标已经刷不出新作品，自动重开一轮
      if (mode === "initial" && !(data.items ?? []).length && data.exhausted) {
        data = await hj.hongjuFeed(1, true);
      }
      if (ticket !== seq.current) return;
      pageRef.current = reset ? 1 : pageRef.current + 1;
      const fresh = (data.items ?? []).filter(item => !seenIdsRef.current.has(item.id));
      const more = !!data.hasMore && !data.exhausted;
      if (!append) {
        seenIdsRef.current = new Set(fresh.map(item => item.id));
        resolvedRef.current = {};
        setResolved({});
        videos.current.clear();
        detailCache.current.clear();
        inflight.current.clear();
        relatedSeq.current++;
        setRelated({ forId: "", status: "idle", items: [] });
        setSheetOpen(false);
        setItems(fresh);
        activeRef.current = 0;
        setActiveIndex(0);
        setAtEnd(false);
        setPaused(false);
        setVideoReady(false);
        setVideoError("");
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
        hasMoreRef.current = more;
        exhaustedRef.current = !more;
        setHasMore(more);
        setExhausted(!more);
      } else {
        fresh.forEach(item => seenIdsRef.current.add(item.id));
        if (fresh.length) {
          setItems(old => mergeUnique(old, fresh));
          hasMoreRef.current = more;
          exhaustedRef.current = !more;
          setHasMore(more);
          setExhausted(!more);
        } else if (!more) {
          hasMoreRef.current = false;
          exhaustedRef.current = true;
          setHasMore(false);
          setExhausted(true);
        }
      }
    } catch (e) {
      if (ticket === seq.current) setError(message(e, "推荐内容加载失败"));
    } finally {
      if (ticket === seq.current) {
        busyRef.current = false;
        setLoading(false);
        setLoadingMore(false);
        setStarted(true);
      }
    }
  }, []);

  useEffect(() => { void load("initial"); }, [load]);

  const getDetail = useCallback((id: string) => {
    const cache = detailCache.current;
    let pending = cache.get(id);
    if (!pending) {
      pending = hj.hongjuDetail(id);
      cache.set(id, pending);
      pending.catch(() => { if (cache.get(id) === pending) cache.delete(id); });
      if (cache.size > 16) {
        for (const key of cache.keys()) {
          if (key !== id) { cache.delete(key); break; }
        }
      }
    }
    return pending;
  }, []);

  const ensureResolved = useCallback((series: hj.HongjuSeries | undefined, warm = false) => {
    if (!series) return;
    const id = series.id;
    if (resolvedRef.current[id] || inflight.current.has(id)) return;
    inflight.current.add(id);
    const update = (next: ResolvedEntry) => {
      resolvedRef.current = { ...resolvedRef.current, [id]: next };
      setResolved(resolvedRef.current);
    };
    update({ status: "loading" });
    (async () => {
      try {
        const [detail, base] = await Promise.all([getDetail(id), hj.hongjuVideoBase()]);
        const first = detail.episodes?.[0];
        if (!first) throw new Error("这部剧暂无可播放的剧集");
        const play = await hj.hongjuPlay(first.id);
        update({ status: "ready", detail, episodeId: first.id, src: `${base}${first.id}`, quality: play.quality || "" });
        // 预取时顺便把开头的视频数据预热进内存，滑到这部剧时可直接起播
        if (warm) void hj.hongjuPrefetch(first.id).catch(() => {});
      } catch (e) {
        update({ status: "error", error: message(e, "剧集加载失败") });
      } finally {
        inflight.current.delete(id);
      }
    })();
  }, [getDetail]);

  const retryResolve = useCallback((id: string) => {
    inflight.current.delete(id);
    const next = { ...resolvedRef.current };
    delete next[id];
    resolvedRef.current = next;
    setResolved(next);
    setVideoError("");
    setVideoReady(false);
  }, []);

  const safeIndex = items.length ? Math.max(0, Math.min(activeIndex, items.length - 1)) : 0;
  const activeItem = items[safeIndex];
  const activeState = activeItem ? resolved[activeItem.id] : undefined;
  const resolvedStatus = activeState?.status ?? "loading";

  // 当前作品：解析片源；顺带裁剪已滑远的缓存
  useEffect(() => {
    if (!started || !activeItem) return;
    ensureResolved(activeItem);
    const current = resolvedRef.current;
    const keys = Object.keys(current);
    if (keys.length <= 12) return;
    const keep = new Set<string>();
    for (let i = Math.max(0, safeIndex - 2); i < Math.min(items.length, safeIndex + 4); i++) keep.add(items[i].id);
    const next: Record<string, ResolvedEntry> = {};
    let changed = false;
    for (const key of keys) {
      if (keep.has(key)) next[key] = current[key];
      else changed = true;
    }
    if (changed) {
      resolvedRef.current = next;
      setResolved(next);
    }
  }, [started, activeItem, activeItem?.id, ensureResolved, safeIndex, items]);

  // 推荐流每批只返回少量作品：当待看缓冲不足 6 部时，后台自动续拉下一批
  useEffect(() => {
    if (!started || loading || loadingMore || error || exhausted || !hasMore) return;
    if (items.length - safeIndex <= 5) void load("more");
  }, [started, loading, loadingMore, error, exhausted, hasMore, items.length, safeIndex, load]);

  // 记录已展示的作品：停留 0.6 秒后再上报，快速连刷只记真正看过的，后续推荐自动去重
  useEffect(() => {
    if (!started || !activeItem?.id) return;
    const id = activeItem.id;
    const timer = window.setTimeout(() => { void hj.hongjuFeedSeen(id).catch(() => {}); }, 600);
    return () => window.clearTimeout(timer);
  }, [started, activeItem?.id]);

  // 预取后面两部：提前解析剧集与片源并预热视频数据，上滑切换后即可秒开
  useEffect(() => {
    if (!started) return;
    for (let offset = 1; offset <= 2; offset++) {
      const item = items[safeIndex + offset];
      if (item) ensureResolved(item, true);
    }
  }, [started, safeIndex, items, ensureResolved]);

  // 重试解析后重新触发解析
  useEffect(() => {
    if (!started || !activeItem) return;
    if (!resolved[activeItem.id]) ensureResolved(activeItem);
  }, [resolved, started, activeItem, ensureResolved]);

  // 当前正在展示的作品 id（供 play() 异步回调判断是否仍是当前视频）
  useEffect(() => {
    activeIdRef.current = activeItem?.id ?? "";
  }, [activeItem?.id]);

  // 切换作品时，先把其余视频一律暂停并静音，避免上一部的声音/进度继续跑
  useEffect(() => {
    const currentId = activeItem?.id ?? "";
    for (const [id, el] of Array.from(videos.current.entries())) {
      if (id === currentId) continue;
      if (!el.paused) el.pause();
      if (!el.muted) el.muted = true;
    }
  }, [activeItem?.id, safeIndex, items, started]);

  // 播放控制：仅在当前可见、未暂停、未打开播放器/选集面板且在播放页时播放
  useEffect(() => {
    if (!activeItem) return;
    const currentId = activeItem.id;
    const video = videos.current.get(currentId);
    if (!video) return;
    const shouldPlay = active && !paused && !player && !atEnd && resolvedStatus === "ready";
    if (!shouldPlay) {
      if (!video.paused) video.pause();
      return;
    }
    video.muted = muted;
    const attempt = video.play();
    if (attempt && typeof attempt.catch === "function") {
      attempt.catch(() => {
        // 已经滑到下一部（或被暂停/切走）时，不再对旧视频重试播放
        if (activeIdRef.current !== currentId) return;
        if (videos.current.get(currentId) !== video) return;
        if (paused || player || atEnd) return;
        // 部分 WebView 禁止有声自动播放：自动静音后重试一次，并由页面提示用户开启声音
        if (!video.muted) {
          video.muted = true;
          setMuted(true);
          video.play().catch(() => {});
        }
      });
    }
  }, [active, activeItem, activeItem?.id, resolvedStatus, activeState?.src, paused, player, atEnd, muted]);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (!items.length) return;
    const h = el.clientHeight || 1;
    const raw = Math.round(el.scrollTop / h);
    if (raw >= items.length) {
      if (!atEnd) setAtEnd(true);
      return;
    }
    if (atEnd) setAtEnd(false);
    const idx = Math.max(0, Math.min(items.length - 1, raw));
    if (idx !== activeRef.current) {
      activeRef.current = idx;
      setActiveIndex(idx);
      setPaused(false);
      setVideoReady(false);
      setVideoError("");
    }
    if (hasMore && !exhausted && idx >= items.length - 2) void load("more");
  };

  const scrollToIndex = (idx: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const target = Math.max(0, Math.min(items.length - 1, idx));
    el.scrollTo({ top: target * el.clientHeight, behavior: "smooth" });
  };

  const goNext = () => {
    if (safeIndex + 1 < items.length) scrollToIndex(safeIndex + 1);
    else flash("已经是最后一部");
  };

  const openPlayer = () => {
    if (!activeItem) return;
    if (!activeState || activeState.status !== "ready" || !activeState.detail) {
      flash(activeState?.status === "error" ? (activeState.error || "剧集加载失败") : "剧集还在加载中，请稍候");
      return;
    }
    setPlayer({ detail: activeState.detail, index: 0 });
  };

  // 相关剧集：取当前作品在红果详情页的「相关作品」（同系列不同季、同 IP 等），不是推荐流里的其它作品
  const loadRelated = useCallback((id: string, title: string) => {
    const ticket = ++relatedSeq.current;
    setRelated({ forId: id, status: "loading", items: [] });
    hj.hongjuRelated(id, title)
      .then(data => {
        if (ticket === relatedSeq.current) setRelated({ forId: id, status: "ready", items: data.items ?? [] });
      })
      .catch(e => {
        if (ticket === relatedSeq.current) setRelated({ forId: id, status: "error", items: [], error: message(e, "相关剧集加载失败") });
      });
  }, []);

  const openRelated = () => {
    if (!activeItem) return;
    setSheetOpen(true);
    const id = activeItem.id;
    const cur = relatedRef.current;
    if (cur.forId !== id || cur.status === "error" || cur.status === "idle") loadRelated(id, activeItem.title);
  };

  const playRelated = (item: hj.HongjuRelated) => {
    if (item.upcoming) return;
    setSheetOpen(false);
    const existing = items.findIndex(x => x.id === item.id);
    if (existing >= 0) { scrollToIndex(existing); return; }
    const target: hj.HongjuSeries = {
      id: item.id,
      title: item.title,
      cover: item.cover,
      description: item.description,
      badge: item.badge || item.label || "",
      tags: item.tags || "",
    };
    seenIdsRef.current.add(item.id);
    const insertAt = safeIndex + 1;
    setItems(old => [...old.slice(0, insertAt), target, ...old.slice(insertAt)]);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = insertAt * el.clientHeight;
      });
    });
    flash(item.season ? `正在播放《${item.title}》${item.season}` : `正在播放《${item.title}》`);
  };

  const tags = (activeItem?.tags || "").split(/[\/,，、|·]/).map(t => t.trim()).filter(Boolean).slice(0, 3);

  return (
    <div className="hj-feed">
      <div className="hj-feed-scroll" ref={scrollRef} onScroll={onScroll}>
        {items.map((item, i) => {
          const state = resolved[item.id];
          const near = Math.abs(i - activeIndex) <= 1;
          return (
            <div
              key={item.id}
              className="hj-feed-item"
              onClick={() => {
                if (i === activeRef.current && state?.status === "ready" && !videoError) setPaused(p => !p);
              }}
            >
              {near && state?.status === "ready" && state.src ? (
                <video
                  key={`${item.id}:${state.episodeId}`}
                  ref={el => {
                    if (el) videos.current.set(item.id, el);
                    else videos.current.delete(item.id);
                  }}
                  className="hj-feed-video"
                  src={state.src}
                  playsInline
                  loop
                  preload="auto"
                  muted={muted}
                  onCanPlay={() => { if (i === activeRef.current) { setVideoReady(true); setVideoError(""); } }}
                  onPlaying={() => { if (i === activeRef.current) { setVideoReady(true); setVideoError(""); } }}
                  onWaiting={() => { if (i === activeRef.current) setVideoReady(false); }}
                  onError={() => { if (i === activeRef.current) { setVideoReady(false); setVideoError("视频加载失败，可能是当前设备无法解码该片源"); } }}
                />
              ) : null}
              {!near || state?.status !== "ready" ? (
                <div className="hj-feed-poster"><Cover cover={item.cover} title={item.title} className="hj-feed-poster-img" /></div>
              ) : null}
            </div>
          );
        })}
        {started && !loading && !error && items.length > 0 && !hasMore ? (
          <div className="hj-feed-item hj-feed-end">
            <IStarsF size={36} />
            <strong>{exhausted ? "本轮随心看已经看完啦" : "已经到底了"}</strong>
            <span>共 {items.length} 部短剧 · 再刷一轮发现更多好剧</span>
            <div className="hj-feed-end-btns">
              <button className="hj-feed-bigbtn primary" onClick={() => void load("reset")}><IRefresh size={15} /> 再刷一轮</button>
              <button className="hj-feed-bigbtn" onClick={onExit}>退出随心看</button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="hj-feed-top">
        <nav className="hj-feed-tabs" aria-label="红剧栏目">
          <button className="on" aria-current="page">随心看</button>
          <button onClick={onFavorites}>收藏</button>
          <button onClick={onAccount}>我的</button>
        </nav>
        <button className="hj-feed-search" aria-label="搜索短剧" title="搜索短剧" onClick={onSearch}><ISearch size={21} /></button>
      </div>

      {muted && !player && items.length ? (
        <button className="hj-feed-mute" onClick={() => { setMuted(false); if (paused) setPaused(false); }}>
          <IVolMute size={14} /> 点击开启声音
        </button>
      ) : null}

      {!atEnd && !items.length ? (
        <div className="hj-feed-center">
          {!started || loading ? (
            <><span className="hj-spinner" /><span>正在为你挑选短剧…</span></>
          ) : (
            <>
              <IInfo size={26} />
              <span>{error || "暂时没有推荐内容"}</span>
              <div className="hj-feed-center-btns">
                <button className="hj-feed-bigbtn primary" onClick={() => void load("reset")}>重试</button>
                <button className="hj-feed-bigbtn" onClick={onExit}>退出随心看</button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {!atEnd && items.length && !player ? (
        resolvedStatus === "loading" ? (
          <div className="hj-feed-center">
            <span className="hj-spinner" />
            <span>正在加载《{activeItem?.title}》…</span>
          </div>
        ) : resolvedStatus === "error" ? (
          <div className="hj-feed-center">
            <IInfo size={24} />
            <span>{activeState?.error || "剧集加载失败"}</span>
            <div className="hj-feed-center-btns">
              <button className="hj-feed-bigbtn primary" onClick={() => activeItem && retryResolve(activeItem.id)}>重试</button>
              <button className="hj-feed-bigbtn" onClick={goNext}>下一部</button>
            </div>
          </div>
        ) : videoError ? (
          <div className="hj-feed-center">
            <IInfo size={24} />
            <span>{videoError}</span>
            <div className="hj-feed-center-btns">
              <button className="hj-feed-bigbtn primary" onClick={() => activeItem && retryResolve(activeItem.id)}>重试</button>
              <button className="hj-feed-bigbtn" onClick={goNext}>下一部</button>
            </div>
          </div>
        ) : !videoReady && !paused ? (
          <div className="hj-feed-center">
            <span className="hj-spinner" />
            <span>正在缓冲…</span>
          </div>
        ) : null
      ) : null}

      {!atEnd && !player && paused && resolvedStatus === "ready" && !videoError ? (
        <div className="hj-feed-paused">
          <span><IPlayF size={28} /></span>
          <em>已暂停 · 点击继续</em>
        </div>
      ) : null}

      {!atEnd && !player && activeItem ? (
        <>
          <div className="hj-feed-side">
            <button aria-label={muted ? "取消静音" : "静音"} title={muted ? "点击开启声音" : "静音"} onClick={() => { setMuted(v => !v); if (paused) setPaused(false); }}>
              <span>{muted ? <IVolMute size={23} /> : <IVol size={23} />}</span>
              <small>{muted ? "静音" : "声音"}</small>
            </button>
            <button aria-label={favoriteIds.has(activeItem.id) ? "取消收藏" : "收藏"} aria-pressed={favoriteIds.has(activeItem.id)} onClick={() => void onToggleFavorite(activeItem)}>
              <span>{favoriteIds.has(activeItem.id) ? <IHeartF size={23} /> : <IHeart size={23} />}</span>
              <small>{favoriteIds.has(activeItem.id) ? "已收藏" : "收藏"}</small>
            </button>
            <button aria-label="相关剧集" onClick={openRelated}>
              <span><IList size={23} /></span>
              <small>相关剧集</small>
            </button>
          </div>
          <div className="hj-feed-copy">
            <h2>{activeItem.title}</h2>
            <div className="hj-feed-meta">
              {activeItem.badge ? <span className="hj-feed-chip">{activeItem.badge}</span> : null}
              {tags.map(tag => <span className="hj-feed-chip" key={tag}>{tag}</span>)}
              {activeState?.detail ? <span className="hj-feed-chip">共 {activeState.detail.episodes.length} 集</span> : null}
            </div>
            <p>{activeItem.description || activeState?.detail?.series?.description || "上滑看下一段 · 下滑回看"}</p>
          </div>
          <div className="hj-feed-footer">
            <button className="hj-feed-watch" onClick={openPlayer}>
              <IPlayF size={16} />
              <span>播放全集{activeState?.detail ? ` · 共 ${activeState.detail.episodes.length} 集` : ""}</span>
              <IChevR size={18} />
            </button>
          </div>
        </>
      ) : null}

      {sheetOpen ? (
        <>
          <div className="hj-feed-mask" onClick={() => setSheetOpen(false)} />
          <div className="hj-feed-sheet" role="dialog" aria-label="相关剧集">
            <div className="hj-feed-sheet-head">
              <strong>
                相关剧集{related.forId === activeItem?.id && related.status === "ready" && related.items.length ? ` · 共 ${related.items.length} 部` : ""}
                {activeItem ? ` · 《${activeItem.title}》` : ""}
              </strong>
              <button className="hj-feed-sheet-close" onClick={() => setSheetOpen(false)}>关闭</button>
            </div>
            <div className="hj-feed-sheet-list">
              {related.status === "loading" || related.forId !== activeItem?.id ? (
                <div className="hj-feed-sheet-tip"><span className="hj-spinner" /> 正在查找相关剧集…</div>
              ) : related.status === "error" ? (
                <div className="hj-feed-sheet-tip">
                  <span>{related.error || "相关剧集加载失败"}</span>
                  <button className="hj-feed-sheet-close" onClick={() => activeItem && loadRelated(activeItem.id, activeItem.title)}>重试</button>
                </div>
              ) : related.items.length === 0 ? (
                <div className="hj-feed-sheet-tip"><span>该作品暂时没有相关剧集（同季 / 同 IP）</span></div>
              ) : (
                related.items.map((item, i) => (
                  <button
                    key={item.id}
                    className="hj-feed-row"
                    disabled={item.upcoming}
                    onClick={() => playRelated(item)}
                  >
                    <span className="hj-feed-row-idx">{i + 1}</span>
                    <span className="hj-feed-row-cover"><Cover cover={item.cover} title={item.title} /></span>
                    <span className="hj-feed-row-meta">
                      <span className="hj-feed-row-title">{item.title}</span>
                      <span className="hj-feed-row-sub">
                        {[item.season, item.label].filter(Boolean).join(" · ") || item.badge || item.description || "相关作品"}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </>
      ) : null}

      {notice ? <div className="hj-feed-notice" role="status">{notice}</div> : null}
      {player ? (
        <PlayerOverlay
          detail={player.detail}
          index={player.index}
          onIndex={i => setPlayer({ detail: player.detail, index: i })}
          onClose={() => { setPlayer(null); setPaused(false); }}
        />
      ) : null}
    </div>
  );
}

function SearchPane({ openDetail }: { openDetail: (id: string) => void }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<hj.HongjuSeries[]>([]);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);
  const seq = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const run = useCallback(async (keyword: string, nextPage: number, reset: boolean) => {
    const q = keyword.trim();
    if (!q) { setError("请输入搜索关键词"); return; }
    const ticket = ++seq.current;
    setLoading(true);
    setError("");
    try {
      const data = await hj.hongjuSearch(q, nextPage);
      if (ticket !== seq.current) return;
      const list = data.items ?? [];
      setItems(old => (reset ? list : mergeUnique(old, list)));
      setHasMore(!!data.hasMore && !data.exhausted);
      setPage(nextPage);
      setSearched(true);
      if (reset && scrollRef.current) scrollRef.current.scrollTop = 0;
    } catch (e) {
      if (ticket === seq.current) {
        setError(message(e, "搜索失败"));
        if (reset) { setItems([]); setSearched(true); }
      }
    } finally {
      if (ticket === seq.current) setLoading(false);
    }
  }, []);

  const submit = (keyword?: string) => {
    const q = (keyword ?? text).trim();
    if (keyword !== undefined) setText(keyword);
    setQuery(q);
    if (!q) { setError("请输入搜索关键词"); return; }
    void run(q, 1, true);
  };

  return (
    <div className="hj-pane">
      <form className="hj-searchbar" onSubmit={e => { e.preventDefault(); submit(); }}>
        <div className="hj-search-input">
          <ISearch size={17} />
          <input value={text} onChange={e => setText(e.target.value)} placeholder="搜索短剧名称、题材或主角" enterKeyHint="search" aria-label="搜索短剧" />
          {text ? <button type="button" className="hj-search-clear" onClick={() => { setText(""); }}>清空</button> : null}
        </div>
        <button type="submit" className="hj-btn primary" disabled={loading && !searched}>搜索</button>
      </form>
      <div className="hj-hot">
        <span>热门</span>
        {HOT_KEYWORDS.map(word => <button key={word} className="hj-hot-chip" onClick={() => submit(word)}>{word}</button>)}
      </div>
      {error ? <PaneError text={error} onRetry={query ? () => void run(query, 1, true) : undefined} /> : null}
      <div className="hj-scroll" ref={scrollRef}>
        {loading && items.length === 0 && <div className="hj-loading"><span className="hj-spinner" /> 正在搜索「{query}」…</div>}
        {!loading && searched && !error && items.length === 0 && (
          <div className="hj-empty"><ISearch size={30} /><strong>没有找到「{query}」相关短剧</strong><span>换个关键词或试试上方热门标签。</span></div>
        )}
        {items.length > 0 && <div className="hj-result-head">{query ? `「${query}」的搜索结果` : "搜索结果"} · 已加载 {items.length} 部</div>}
        <div className="hj-grid">
          {items.map(item => <SeriesCard key={item.id} series={item} onOpen={openDetail} />)}
        </div>
        {loading && items.length > 0 && <div className="hj-loading"><span className="hj-spinner" /> 正在加载下一页…</div>}
        {!loading && items.length > 0 && hasMore && (
          <div className="hj-more"><button className="hj-btn ghost" onClick={() => void run(query, page + 1, false)}>加载更多</button></div>
        )}
        {!loading && items.length > 0 && !hasMore && <div className="hj-end">已经到底了</div>}
      </div>
    </div>
  );
}

function FavoritesPane({ account, items, loading, error, onRefresh, onLogin, openDetail }: {
  account: hj.HongjuAccount | null;
  items: hj.HongjuFavorite[];
  loading: boolean;
  error: string;
  onRefresh: () => void;
  onLogin: () => void;
  openDetail: (id: string) => void;
}) {
  const signedIn = !!account?.signedIn;
  return (
    <div className="hj-pane">
      <div className="hj-pane-actions">
        <span className="hj-pane-hint">{signedIn ? "本机收藏 · 已合并红果账号收藏" : "本机收藏 · 无需登录"} · 共 {items.length} 部</span>
        <div className="hj-pane-btns">
          {!signedIn ? <button className="hj-btn ghost" onClick={onLogin}>登录红果同步</button> : null}
          <button className="hj-btn ghost" disabled={loading} onClick={onRefresh}><IRefresh size={15} /> 刷新</button>
        </div>
      </div>
      {error ? <PaneError text={error} onRetry={onRefresh} /> : null}
      <div className="hj-scroll">
        {loading && items.length === 0 && <div className="hj-loading"><span className="hj-spinner" /> 正在加载收藏…</div>}
        {!loading && !error && items.length === 0 && (
          <div className="hj-empty"><IHeart size={32} /><strong>还没有收藏</strong><span>在作品详情或随心看点「收藏」，短剧就会出现在这里，直接保存在本机。</span></div>
        )}
        <div className="hj-grid">
          {items.map(item => <SeriesCard key={item.id} series={item} onOpen={openDetail} />)}
        </div>
      </div>
    </div>
  );
}

function AccountPane({ account, error, onAccount, onRefresh }: {
  account: hj.HongjuAccount | null;
  error: string;
  onAccount: (next: hj.HongjuAccount) => void;
  onRefresh: () => void;
}) {
  const [mode, setMode] = useState<"qr" | "sms">("qr");
  const signedIn = !!account?.signedIn;

  // ---- 扫码登录 ----
  const [qr, setQr] = useState<{ image: string; expiresIn: number } | null>(null);
  const [qrError, setQrError] = useState("");
  const [qrLoading, setQrLoading] = useState(false);
  const [qrNonce, setQrNonce] = useState(0);
  const [expiresAt, setExpiresAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [qrConfirmed, setQrConfirmed] = useState(false);
  const qrLeft = qr ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : 0;
  const qrExpired = !!qr && qrLeft <= 0;

  useEffect(() => {
    if (signedIn || mode !== "qr") return;
    let cancelled = false;
    setQrLoading(true);
    setQrError("");
    setQrConfirmed(false);
    setQr(null);
    hj.hongjuLoginQr()
      .then(data => {
        if (cancelled) return;
        setQr(data);
        setExpiresAt(Date.now() + Math.max(30, data.expiresIn || 120) * 1000);
        setNow(Date.now());
      })
      .catch(e => { if (!cancelled) setQrError(message(e, "获取二维码失败")); })
      .finally(() => { if (!cancelled) setQrLoading(false); });
    return () => { cancelled = true; };
  }, [mode, qrNonce, signedIn]);

  useEffect(() => {
    if (!qr || signedIn || mode !== "qr" || qrConfirmed) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [qr, signedIn, mode, qrConfirmed]);

  useEffect(() => {
    if (!qr || signedIn || mode !== "qr" || qrConfirmed || qrExpired) return;
    let cancelled = false;
    let inflight = false;
    const timer = window.setInterval(async () => {
      if (inflight) return;
      inflight = true;
      try {
        const res = await hj.hongjuLoginQrPoll();
        if (cancelled) return;
        if (res.state === "confirmed") {
          setQrConfirmed(true);
          onAccount({ signedIn: true, profile: res.profile });
        }
      } catch {
        /* 网络抖动时继续等待下一次轮询 */
      } finally {
        inflight = false;
      }
    }, 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [qr, signedIn, mode, qrConfirmed, qrExpired, onAccount]);

  // ---- 短信登录 ----
  const [mobile, setMobile] = useState("");
  const [code, setCode] = useState("");
  const [smsHint, setSmsHint] = useState("");
  const [smsError, setSmsError] = useState("");
  const [retryLeft, setRetryLeft] = useState(0);
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    if (retryLeft <= 0) return;
    const timer = window.setInterval(() => setRetryLeft(v => (v > 0 ? v - 1 : 0)), 1000);
    return () => window.clearInterval(timer);
  }, [retryLeft]);

  const sendCode = async () => {
    const number = mobile.trim();
    if (!/^\+?[0-9]{6,15}$/.test(number)) { setSmsError("请输入正确的手机号"); return; }
    setSending(true);
    setSmsError("");
    try {
      const res = await hj.hongjuLoginSend(number);
      setSmsHint(`验证码已发送至 ${res.mobile}`);
      setRetryLeft(Math.max(1, Math.round(res.retrySeconds || 60)));
    } catch (e) {
      setSmsError(message(e, "发送验证码失败"));
    } finally {
      setSending(false);
    }
  };

  const verify = async () => {
    if (!code.trim()) { setSmsError("请输入验证码"); return; }
    setVerifying(true);
    setSmsError("");
    try {
      const res = await hj.hongjuLoginVerify(code);
      onAccount({ signedIn: true, profile: res.profile });
    } catch (e) {
      setSmsError(message(e, "登录失败"));
    } finally {
      setVerifying(false);
    }
  };

  const [loggingOut, setLoggingOut] = useState(false);
  const logout = async () => {
    setLoggingOut(true);
    try {
      await hj.hongjuLogout();
      onAccount({ signedIn: false });
      setQr(null);
      setMobile("");
      setCode("");
      setSmsHint("");
    } catch (e) {
      setSmsError(message(e, "退出登录失败"));
    } finally {
      setLoggingOut(false);
    }
  };

  if (account === null) {
    return (
      <div className="hj-pane">
        {error ? <PaneError text={error} onRetry={onRefresh} /> : <div className="hj-loading"><span className="hj-spinner" /> 正在读取红果账号…</div>}
      </div>
    );
  }

  if (account.signedIn) {
    const name = account.profile?.nickname || "红果用户";
    return (
      <div className="hj-pane">
        <div className="hj-scroll">
          <div className="hj-account-card">
            <div className="hj-avatar">{name.slice(0, 1)}</div>
            <div className="hj-account-meta">
              <strong>{name}</strong>
              <span>{account.profile?.id ? `红果账号 ID：${account.profile.id}` : "已登录红果账号"}</span>
            </div>
            <div className="hj-account-btns">
              <button className="hj-btn ghost" onClick={onRefresh}>刷新</button>
              <button className="hj-btn danger" disabled={loggingOut} onClick={() => void logout()}>{loggingOut ? "退出中…" : "退出登录"}</button>
            </div>
          </div>
          {account.warning ? <div className="hj-note">{account.warning}</div> : null}
          <div className="hj-account-tips">
            <strong>已开启的功能</strong>
            <ul>
              <li>收藏同步：在作品详情页收藏的短剧会保存到红果账号。</li>
              <li>个性化随心看：推荐内容会结合你的观看口味。</li>
            </ul>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="hj-pane">
      <div className="hj-scroll">
        <div className="hj-login">
          <div className="hj-login-head">
            <h2>登录红果账号</h2>
            <p>使用「红果短剧」App 扫码，或使用绑定手机号接收验证码登录。</p>
          </div>
          <div className="hj-login-tabs" role="tablist">
            <button role="tab" aria-selected={mode === "qr"} className={mode === "qr" ? "on" : ""} onClick={() => setMode("qr")}>扫码登录</button>
            <button role="tab" aria-selected={mode === "sms"} className={mode === "sms" ? "on" : ""} onClick={() => setMode("sms")}>手机号登录</button>
          </div>

          {mode === "qr" ? (
            <div className="hj-qr-box">
              {qrLoading && <div className="hj-qr-placeholder"><span className="hj-spinner" /> 正在生成二维码…</div>}
              {!qrLoading && qrError && (
                <div className="hj-qr-placeholder error">
                  <span>{qrError}</span>
                  <button className="hj-btn primary" onClick={() => setQrNonce(v => v + 1)}>重新获取</button>
                </div>
              )}
              {!qrLoading && !qrError && qr && (
                <>
                  <div className={`hj-qr-frame ${qrExpired ? "expired" : ""}`}>
                    <img src={qr.image} alt="红果登录二维码" />
                    {qrExpired && (
                      <div className="hj-qr-mask">
                        <span>二维码已过期</span>
                        <button className="hj-btn primary" onClick={() => setQrNonce(v => v + 1)}>刷新二维码</button>
                      </div>
                    )}
                  </div>
                  <div className="hj-qr-status">
                    {qrExpired ? "请刷新二维码后重新扫码" : `请打开红果短剧 App 扫一扫 · ${qrLeft} 秒后过期`}
                  </div>
                  <div className="hj-qr-help">扫码后在手机上确认登录，本页会自动完成登录。</div>
                </>
              )}
            </div>
          ) : (
            <div className="hj-sms">
              <label className="hj-field">
                <span>手机号</span>
                <input value={mobile} onChange={e => setMobile(e.target.value)} inputMode="tel" autoComplete="tel" placeholder="请输入红果账号绑定的手机号" aria-label="手机号" />
              </label>
              <label className="hj-field">
                <span>验证码</span>
                <div className="hj-field-row">
                  <input value={code} onChange={e => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" placeholder="请输入短信验证码" aria-label="验证码" />
                  <button className="hj-btn ghost" disabled={sending || retryLeft > 0} onClick={() => void sendCode()}>
                    {sending ? "发送中…" : retryLeft > 0 ? `${retryLeft} 秒后重发` : "获取验证码"}
                  </button>
                </div>
              </label>
              {smsHint ? <div className="hj-note">{smsHint}</div> : null}
              {smsError ? <div className="hj-error" role="alert">{smsError}</div> : null}
              <button className="hj-btn primary block" disabled={verifying} onClick={() => void verify()}>{verifying ? "登录中…" : "登录"}</button>
              <div className="hj-qr-help">验证码由红果短剧官方发送，请勿泄露给他人。</div>
            </div>
          )}

          <div className="hj-login-note">
            <IInfo size={14} />
            <span>登录凭据只保存在本机，用于同步红果账号的收藏与个性化推荐。</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function DetailOverlay({ detailId, detail, loading, error, favorited, favBusy, onBack, onRetry, onPlay, onToggleFavorite }: {
  detailId: string;
  detail: hj.HongjuDetail | null;
  loading: boolean;
  error: string;
  favorited: boolean;
  favBusy: boolean;
  onBack: () => void;
  onRetry: () => void;
  onPlay: (detail: hj.HongjuDetail, index: number) => void;
  onToggleFavorite: () => void;
}) {
  const tags = useMemo(() => {
    const raw = detail?.series.tags || "";
    return raw.split(/[\/,，、|·]/).map(t => t.trim()).filter(Boolean).slice(0, 6);
  }, [detail]);

  return (
    <div className="hj-overlay hj-detail">
      <div className="hj-overlay-bar">
        <button className="hj-icon-btn" onClick={onBack} aria-label="返回"><IBack size={20} /></button>
        <strong>作品详情</strong>
        <div className="hj-overlay-actions">
          <button className={`hj-btn ${favorited ? "liked" : "ghost"}`} disabled={favBusy || !detail} onClick={onToggleFavorite}>
            {favorited ? <IHeartF size={15} /> : <IHeart size={15} />} {favorited ? "已收藏" : "收藏"}
          </button>
        </div>
      </div>
      <div className="hj-detail-body">
        {loading && <div className="hj-loading"><span className="hj-spinner" /> 正在读取剧集信息…</div>}
        {error && <PaneError text={error} onRetry={onRetry} />}
        {detail && (
          <>
            <div className="hj-hero">
              <div className="hj-hero-cover">
                <Cover cover={detail.series.cover} title={detail.series.title} className="hj-hero-img" />
              </div>
              <div className="hj-hero-info">
                <h2>{detail.series.title}</h2>
                <div className="hj-hero-chips">
                  {detail.series.badge ? <span className="hj-chip solid">{detail.series.badge}</span> : null}
                  <span className="hj-chip">共 {detail.episodes.length} 集</span>
                  {tags.map(tag => <span className="hj-chip" key={tag}>{tag}</span>)}
                </div>
                {detail.series.description ? <p>{detail.series.description}</p> : null}
                <div className="hj-hero-actions">
                  <button className="hj-btn primary big" onClick={() => onPlay(detail, 0)}><IPlayF size={16} /> 播放第 1 集</button>
                </div>
              </div>
            </div>
            <div className="hj-section-title">选集 <span>共 {detail.episodes.length} 集 · 点击即播</span></div>
            <div className="hj-episodes">
              {detail.episodes.map((ep, i) => (
                <button key={ep.id} className="hj-ep" onClick={() => onPlay(detail, i)} title={ep.title}>
                  <span>{ep.index}</span>
                </button>
              ))}
              {!detail.episodes.length && <div className="hj-empty compact"><span>没有找到可播放的剧集。</span></div>}
            </div>
            <div className="hj-detail-id">作品编号 {detailId || detail.series.id}</div>
          </>
        )}
      </div>
    </div>
  );
}

function fmtTime(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0:00";
  const total = Math.floor(value);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

/** 快进 / 快退步长（秒）。 */
const SEEK_STEP = 10;

/** 播放全集：左右点击 ±10 秒、中间暂停/继续、上下滑切集、横屏视频可切横屏、底部进度条可拖动。 */
function PlayerOverlay({ detail, index, onIndex, onClose }: {
  detail: hj.HongjuDetail;
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const store = useStore();
  const episodes = detail.episodes;
  const safeIndex = Math.max(0, Math.min(index, episodes.length - 1));
  const ep = episodes[safeIndex];
  const hasPrev = safeIndex > 0;
  const hasNext = safeIndex < episodes.length - 1;

  const [src, setSrc] = useState("");
  const [quality, setQuality] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const [resolvedId, setResolvedId] = useState("");
  const [paused, setPaused] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [landscape, setLandscape] = useState(false);
  const [flash, setFlash] = useState("");
  const [hint, setHint] = useState("");
  const [durationMs, setDurationMs] = useState(0);
  const [dmPrefs, setDmPrefs] = useState<DanmakuPrefs>(() => loadDanmakuPrefs());
  const [dmSheet, setDmSheet] = useState(false);
  const [dmStatus, setDmStatus] = useState<"idle" | "loading" | "ready" | "empty" | "error">("idle");
  const [dmRetry, setDmRetry] = useState(0);
  const [dmActive, setDmActive] = useState<ActiveDanmaku[]>([]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const flashTimer = useRef<number | undefined>(undefined);
  const hintTimer = useRef<number | undefined>(undefined);
  const pointerStart = useRef<{ x: number; y: number; t: number; id: number } | null>(null);
  const onIndexRef = useRef(onIndex);
  onIndexRef.current = onIndex;
  const safeIndexRef = useRef(safeIndex);
  safeIndexRef.current = safeIndex;
  const episodeCountRef = useRef(episodes.length);
  episodeCountRef.current = episodes.length;

  // 弹幕运行时状态：用 ref 给高频的 timeupdate 回调读取，避免闭包拿到旧值
  const dmPrefsRef = useRef(dmPrefs);
  dmPrefsRef.current = dmPrefs;
  const dmEnabledRef = useRef(dmPrefs.enabled);
  dmEnabledRef.current = dmPrefs.enabled;
  const dmAllRef = useRef<hj.HongjuDanmakuItem[]>([]);
  const dmLastMsRef = useRef(0);
  const dmLaneFreeRef = useRef<number[]>([]);
  const dmTicketRef = useRef(0);
  const dmSeqRef = useRef(0);

  const showFlash = useCallback((text: string) => {
    setFlash(text);
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(""), 700);
  }, []);
  const showHint = useCallback((text: string) => {
    setHint(text);
    if (hintTimer.current) window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(""), 1500);
  }, []);
  useEffect(() => () => {
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    if (hintTimer.current) window.clearTimeout(hintTimer.current);
  }, []);

  // 解析当前集片源
  useEffect(() => {
    if (!ep) return;
    let cancelled = false;
    setSrc("");
    setQuality("");
    setError("");
    setDecodeError(false);
    setLoading(true);
    setResolvedId("");
    (async () => {
      try {
        const [play, base] = await Promise.all([hj.hongjuPlay(ep.id), hj.hongjuVideoBase()]);
        if (cancelled) return;
        setQuality(play.quality || "");
        setResolvedId(ep.id);
        setSrc(`${base}${ep.id}`);
      } catch (e) {
        if (!cancelled) setError(message(e, "无法解析该剧集，请稍后重试"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [ep, attempt]);

  // 换集后重置当前集的进度状态与弹幕
  useEffect(() => {
    setTime(0);
    setDuration(0);
    setDurationMs(0);
    setBuffered(0);
    setPaused(false);
    setWaiting(false);
    setFlash("");
    dmTicketRef.current++;
    dmAllRef.current = [];
    dmLastMsRef.current = 0;
    dmLaneFreeRef.current = [];
    setDmActive([]);
    setDmStatus("idle");
  }, [resolvedId]);

  // 弹幕偏好保存到本机
  useEffect(() => {
    try { window.localStorage.setItem(DANMAKU_KEY, JSON.stringify(dmPrefs)); } catch { /* 忽略存储失败 */ }
  }, [dmPrefs]);

  // 读取本集时间轴弹幕：先取第一段，再按 nextMS / nextCursor 续读，直到本集结束
  useEffect(() => {
    const seriesId = detail.series.id;
    if (!ep) return;
    if (!dmPrefs.enabled) {
      setDmStatus("idle");
      return;
    }
    if (durationMs <= 0) return;
    if (!/^[0-9]{6,30}$/.test(seriesId) || !/^[0-9]{6,30}$/.test(ep.id)) {
      setDmStatus("error");
      return;
    }
    const ticket = ++dmTicketRef.current;
    const epId = ep.id;
    dmAllRef.current = [];
    setDmActive([]);
    setDmStatus("loading");
    (async () => {
      const all: hj.HongjuDanmakuItem[] = [];
      let start = 0;
      let cursor = "";
      let ok = false;
      for (let step = 0; step < 16; step++) {
        const page = await hj.hongjuDanmaku(seriesId, epId, start, durationMs, cursor);
        if (ticket !== dmTicketRef.current) return;
        ok = true;
        for (const item of page.items ?? []) {
          if (item && item.text) all.push(item);
        }
        all.sort((a, b) => a.timeMS - b.timeMS);
        dmAllRef.current = all.slice();
        if (all.length) setDmStatus("ready");
        if (!page.hasMore || !page.nextCursor || page.nextMS <= start || page.nextMS >= durationMs) break;
        start = page.nextMS;
        cursor = page.nextCursor;
      }
      if (ticket !== dmTicketRef.current || !ok) return;
      setDmStatus(all.length ? "ready" : "empty");
    })().catch(() => {
      if (ticket !== dmTicketRef.current) return;
      // 已拿到部分弹幕时继续用，只有一条都没有才提示失败
      setDmStatus(dmAllRef.current.length ? "ready" : "error");
    });
  }, [ep?.id, detail.series.id, durationMs, dmPrefs.enabled, dmRetry]);

  // 去掉一条已经飘完的弹幕
  const removeDanmaku = useCallback((key: string) => {
    setDmActive(old => old.filter(item => item.key !== key));
  }, []);

  // 拖动进度条 / 快进快退后，从新的播放位置重新对齐弹幕
  const resetDanmakuAt = useCallback((seconds: number) => {
    dmLastMsRef.current = Math.max(0, seconds) * 1000;
    dmLaneFreeRef.current = [];
    setDmActive([]);
  }, []);

  // 按播放时间把到点的弹幕放进轨道（顶部区域按行排布，同行按文字宽度留出间隔避免重叠）
  const spawnDanmaku = useCallback((seconds: number) => {
    const nowMs = seconds * 1000;
    const prevMs = dmLastMsRef.current;
    dmLastMsRef.current = nowMs;
    if (!dmEnabledRef.current) return;
    const list = dmAllRef.current;
    if (!list.length) return;
    // 进度条被拖动或发生跳转：清掉残影，跳过被跳过的弹幕
    if (nowMs < prevMs - 800 || nowMs > prevMs + 2500) {
      dmLaneFreeRef.current = [];
      setDmActive([]);
      return;
    }
    if (nowMs <= prevMs) return;
    const due = list.filter(item => item.timeMS > prevMs && item.timeMS <= nowMs);
    if (!due.length) return;
    const prefs = dmPrefsRef.current;
    const stage = stageRef.current;
    const width = stage?.clientWidth || window.innerWidth || 360;
    const height = stage?.clientHeight || window.innerHeight || 640;
    const fontSize = prefs.size;
    const laneHeight = Math.round(fontSize * 1.95);
    const topOffset = landscapeRef.current ? 46 : 8;
    const areaHeight = Math.max(laneHeight, Math.round((height - topOffset) * prefs.area));
    const laneCount = Math.max(1, Math.floor(areaHeight / laneHeight));
    const lanes = dmLaneFreeRef.current;
    const speed = 96 * prefs.speed;
    const nowSec = seconds;
    const spawned: ActiveDanmaku[] = [];
    for (const item of due) {
      let lane = -1;
      for (let i = 0; i < laneCount; i++) {
        if ((lanes[i] ?? 0) <= nowSec) { lane = i; break; }
      }
      // 所有轨道都还占着就跳过这一条，宁缺勿叠
      if (lane < 0) continue;
      const textWidth = Math.min(width * 1.6, item.text.length * fontSize * 1.05 + 16);
      // 上一条完全进入画面后再允许下一条进同一行，避免追尾重叠
      lanes[lane] = nowSec + (textWidth + 24) / speed + 0.25;
      spawned.push({
        key: `${item.id}:${++dmSeqRef.current}`,
        text: item.text,
        top: topOffset + lane * laneHeight,
        duration: Math.max(3.4, Math.min(15, (width + textWidth) / speed)),
        width,
      });
    }
    if (!spawned.length) return;
    setDmActive(old => {
      const next = [...old, ...spawned];
      return next.length > 80 ? next.slice(next.length - 80) : next;
    });
  }, []);

  // 播放全集时按视频本身的宽高自动切换屏幕方向：横屏片源自动横过来，竖屏片源保持/回到竖屏。
  // 注意：store 对象每次状态变化都会换新引用，退出清理只能依赖空数组并用 ref 持有最新 store，
  // 否则 setFs(true) 引起的重渲染会把 effect 当成卸载执行清理，刚切的横屏会被立刻转回竖屏。
  const wantLandscapeRef = useRef(false);
  const landscapeRef = useRef(false);
  landscapeRef.current = landscape;
  const storeRef = useRef(store);
  storeRef.current = store;
  const healTimer = useRef<number | undefined>(undefined);
  const healAttempts = useRef(0);

  const applyOrientation = useCallback((next: boolean) => {
    if (wantLandscapeRef.current === next) return;
    wantLandscapeRef.current = next;
    landscapeRef.current = next;
    healAttempts.current = 0;
    setLandscape(next);
    if (next) {
      void setMobileOrientation(true).catch(() => showHint("当前设备无法切换横屏"));
      storeRef.current.setFs(true);
    } else {
      storeRef.current.setFs(false);
      void setMobileOrientation(false).catch(() => {});
    }
  }, [showHint]);

  useEffect(() => () => {
    if (landscapeRef.current) {
      landscapeRef.current = false;
      wantLandscapeRef.current = false;
      void setMobileOrientation(false).catch(() => {});
      storeRef.current.setFs(false);
    }
  }, []);

  // 横屏守护：若系统或其它逻辑把方向扳回竖屏（视口仍是竖的），自动再请求一次横屏，最多重试 3 次。
  useEffect(() => {
    if (!landscape) return;
    const check = () => {
      if (!wantLandscapeRef.current) return;
      if (window.innerWidth > window.innerHeight) { healAttempts.current = 0; return; }
      if (healAttempts.current >= 3) return;
      if (healTimer.current) window.clearTimeout(healTimer.current);
      healTimer.current = window.setTimeout(() => {
        if (wantLandscapeRef.current && window.innerWidth <= window.innerHeight && healAttempts.current < 3) {
          healAttempts.current += 1;
          void setMobileOrientation(true).catch(() => {});
        }
      }, 350);
    };
    window.addEventListener("resize", check);
    window.addEventListener("orientationchange", check);
    return () => {
      window.removeEventListener("resize", check);
      window.removeEventListener("orientationchange", check);
      if (healTimer.current) window.clearTimeout(healTimer.current);
    };
  }, [landscape]);

  const goEpisode = useCallback((delta: number) => {
    const next = safeIndexRef.current + delta;
    const count = episodeCountRef.current;
    if (next < 0) { showHint("已经是第一集了"); return; }
    if (next >= count) { showHint("已经是最后一集了"); return; }
    showHint(delta > 0 ? `下一集 · 第 ${next + 1} 集` : `上一集 · 第 ${next + 1} 集`);
    onIndexRef.current(next);
  }, [showHint]);

  const seekBy = useCallback((delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const next = Math.max(0, total ? Math.min(total, video.currentTime + delta) : video.currentTime + delta);
    try { video.currentTime = next; } catch { /* ignore */ }
    setTime(next);
    resetDanmakuAt(next);
    showFlash(`${delta < 0 ? "快退" : "快进"} ${Math.abs(delta)} 秒 · ${fmtTime(next)}`);
  }, [resetDanmakuAt, showFlash]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => setPaused(true));
    else video.pause();
  }, []);

  const closePlayer = useCallback(() => {
    if (landscapeRef.current) {
      landscapeRef.current = false;
      wantLandscapeRef.current = false;
      void setMobileOrientation(false).catch(() => {});
      storeRef.current.setFs(false);
    }
    onClose();
  }, [onClose]);

  // 安卓返回键：播放器打开时先关播放器（会同时恢复竖屏），不要被全局的 setFs(false) 抢走。
  useEffect(() => registerBackHandler(() => { closePlayer(); return true; }, 20), [closePlayer]);

  const isControlTarget = (target: EventTarget | null) => {
    const el = target as HTMLElement | null;
    return !!el && !!el.closest("button, input, .hj-ctrl, .hj-stage-tip");
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isControlTarget(e.target)) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointerStart.current = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = pointerStart.current;
    if (!start || start.id !== e.pointerId) return;
    pointerStart.current = null;
    if (isControlTarget(e.target)) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const elapsed = Date.now() - start.t;
    // 上滑下一集 / 下滑上一集
    if (Math.abs(dy) >= 56 && Math.abs(dy) > Math.abs(dx) * 1.2) {
      goEpisode(dy < 0 ? 1 : -1);
      return;
    }
    // 其余按点击处理：左右两侧快退/快进，中间暂停或继续
    if (Math.hypot(dx, dy) > 26 || elapsed > 650) return;
    const rect = stageRef.current?.getBoundingClientRect();
    const width = rect?.width || window.innerWidth;
    const x = e.clientX - (rect?.left ?? 0);
    if (x < width * 0.34) seekBy(-SEEK_STEP);
    else if (x > width * 0.66) seekBy(SEEK_STEP);
    else togglePlay();
  };

  const onPointerCancel = () => { pointerStart.current = null; };

  if (!ep) {
    return (
      <div className="hj-overlay hj-player">
        <div className="hj-overlay-bar">
          <button className="hj-icon-btn" onClick={closePlayer} aria-label="关闭播放"><IBack size={20} /></button>
          <div className="hj-overlay-title"><strong>{detail.series.title}</strong></div>
        </div>
        <div className="hj-stage"><div className="hj-stage-tip"><IInfo size={22} /><span>该作品暂无可播放的剧集。</span></div></div>
      </div>
    );
  }

  const progress = duration > 0 ? Math.max(0, Math.min(100, (time / duration) * 100)) : 0;
  const bufferedPct = duration > 0 ? Math.max(0, Math.min(100, (buffered / duration) * 100)) : 0;
  const seekMax = duration > 0 ? duration : 1;
  const seekValue = Math.min(time, duration > 0 ? duration : 0);

  return (
    <div className={`hj-overlay hj-player${landscape ? " is-landscape" : ""}`}>
      <div className="hj-overlay-bar">
        <button className="hj-icon-btn" onClick={closePlayer} aria-label="关闭播放"><IBack size={20} /></button>
        <div className="hj-overlay-title">
          <strong>{detail.series.title}</strong>
          <span>{ep.title}{quality ? ` · ${quality}` : ""}</span>
        </div>
        <div className="hj-overlay-actions">
          {landscape ? <span className="hj-orient-tag">横屏播放</span> : null}
          <button
            className={`hj-dm-btn ${dmPrefs.enabled ? "on" : ""}`}
            aria-pressed={dmPrefs.enabled}
            aria-label={dmPrefs.enabled ? "关闭弹幕" : "开启弹幕"}
            title={dmPrefs.enabled ? "关闭弹幕" : "开启弹幕"}
            onClick={() => setDmPrefs(p => ({ ...p, enabled: !p.enabled }))}
          >弹</button>
          <button className="hj-icon-btn" aria-label="弹幕设置" title="弹幕设置" onClick={() => setDmSheet(true)}><ISettings size={18} /></button>
          <button className="hj-btn ghost hj-nav-btn" disabled={!hasPrev} onClick={() => goEpisode(-1)}>上一集</button>
          <button className="hj-btn ghost hj-nav-btn" disabled={!hasNext} onClick={() => goEpisode(1)}>下一集</button>
        </div>
      </div>
      <div
        className="hj-stage"
        ref={stageRef}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        {loading && <div className="hj-stage-tip"><span className="hj-spinner" /> 正在解析第 {ep.index} 集片源…</div>}
        {!loading && error && (
          <div className="hj-stage-tip error">
            <IInfo size={24} />
            <span>{error}</span>
            <div className="hj-stage-btns">
              <button className="hj-btn primary" onClick={() => setAttempt(v => v + 1)}>重试</button>
              {hasNext ? <button className="hj-btn ghost" onClick={() => goEpisode(1)}>试下一集</button> : null}
            </div>
          </div>
        )}
        {!loading && !error && decodeError && (
          <div className="hj-stage-tip error">
            <IInfo size={24} />
            <span>无法在本机播放第 {ep.index} 集：片源为 HEVC（H.265）编码，当前设备可能缺少对应解码器。</span>
            <div className="hj-stage-btns">
              <button className="hj-btn primary" onClick={() => { setDecodeError(false); setAttempt(v => v + 1); }}>重试</button>
              {hasNext ? <button className="hj-btn ghost" onClick={() => goEpisode(1)}>试下一集</button> : null}
            </div>
          </div>
        )}
        {!loading && !error && src && !decodeError && (
          <>
            <video
              key={resolvedId}
              ref={videoRef}
              className="hj-video"
              src={src}
              autoPlay
              playsInline
              preload="auto"
              onLoadedMetadata={e => {
                const v = e.currentTarget;
                const total = Number.isFinite(v.duration) ? v.duration : 0;
                setDuration(total);
                setDurationMs(total > 0 ? Math.min(86_400_000, Math.round(total * 1000)) : 0);
                if (v.videoWidth > 0 && v.videoHeight > 0) applyOrientation(v.videoWidth > v.videoHeight);
              }}
              onTimeUpdate={e => {
                const current = e.currentTarget.currentTime;
                setTime(current);
                spawnDanmaku(current);
              }}
              onProgress={e => {
                const v = e.currentTarget;
                try { if (v.buffered.length) setBuffered(v.buffered.end(v.buffered.length - 1)); } catch { /* ignore */ }
              }}
              onPlay={() => { setPaused(false); setWaiting(false); }}
              onPlaying={() => { setPaused(false); setWaiting(false); }}
              onPause={() => setPaused(true)}
              onWaiting={() => setWaiting(true)}
              onCanPlay={() => setWaiting(false)}
              onError={() => setDecodeError(true)}
              onEnded={() => {
                const current = safeIndexRef.current;
                if (current < episodeCountRef.current - 1) onIndexRef.current(current + 1);
              }}
            />
            {dmPrefs.enabled && dmActive.length > 0 ? (
              <div className={`hj-dm-layer${paused ? " is-paused" : ""}`} aria-hidden="true">
                {dmActive.map(item => (
                  <span
                    key={item.key}
                    className="hj-dm-item"
                    style={{
                      top: item.top,
                      fontSize: dmPrefs.size,
                      opacity: dmPrefs.opacity,
                      animationDuration: `${item.duration}s`,
                      ["--dm-w" as string]: `${item.width}px`,
                    } as React.CSSProperties}
                    onAnimationEnd={() => removeDanmaku(item.key)}
                  >{item.text}</span>
                ))}
              </div>
            ) : null}
            {waiting && !paused ? <div className="hj-player-spin"><span className="hj-spinner" /></div> : null}
            {paused && !waiting ? (
              <div className="hj-player-center">
                <span><IPlayF size={30} /></span>
                <em>点击屏幕继续播放</em>
              </div>
            ) : null}
            {flash ? <div className="hj-player-flash">{flash}</div> : null}
          </>
        )}
        {hint ? <div className="hj-player-hint">{hint}</div> : null}
      </div>
      <div className="hj-player-bar hj-ctrl">
        <button className="hj-icon-btn" onClick={togglePlay} aria-label={paused ? "播放" : "暂停"}>
          {paused ? <IPlayF size={18} /> : <IPauseF size={18} />}
        </button>
        <span className="hj-player-time">{fmtTime(time)}</span>
        <div className="hj-player-progress">
          <div className="hj-player-track">
            <div className="hj-player-buffered" style={{ width: `${bufferedPct}%` }} />
            <div className="hj-player-fill" style={{ width: `${progress}%` }} />
            <input
              type="range"
              min={0}
              max={seekMax}
              step={0.1}
              value={seekValue}
              onChange={e => {
                const v = e.currentTarget.valueAsNumber || 0;
                setTime(v);
                resetDanmakuAt(v);
                if (videoRef.current) {
                  try { videoRef.current.currentTime = v; } catch { /* ignore */ }
                }
              }}
              aria-label="播放进度"
            />
          </div>
        </div>
        <span className="hj-player-time">{fmtTime(duration)}</span>
        <button className="hj-icon-btn" disabled={!hasPrev} onClick={() => goEpisode(-1)} aria-label="上一集"><INext size={16} className="rotate-180" /></button>
        <button className="hj-icon-btn" disabled={!hasNext} onClick={() => goEpisode(1)} aria-label="下一集"><INext size={16} /></button>
      </div>
      <div className="hj-epstrip" aria-label="选集">
        {episodes.map((item, i) => (
          <button key={item.id} className={`hj-ep ${i === safeIndex ? "on" : ""}`} onClick={() => onIndex(i)}>{item.index}</button>
        ))}
      </div>
      {dmSheet ? (
        <>
          <div className="hj-dm-mask" onClick={() => setDmSheet(false)} />
          <div className="hj-dm-sheet hj-ctrl" role="dialog" aria-label="弹幕设置">
            <div className="hj-dm-head">
              <strong>弹幕设置</strong>
              <button className="hj-dm-done" onClick={() => setDmSheet(false)}>完成</button>
            </div>
            <div className="hj-dm-row">
              <span>显示弹幕</span>
              <button
                className={`hj-dm-switch ${dmPrefs.enabled ? "on" : ""}`}
                role="switch"
                aria-checked={dmPrefs.enabled}
                aria-label="显示弹幕"
                onClick={() => setDmPrefs(p => ({ ...p, enabled: !p.enabled }))}
              ><i /></button>
            </div>
            <div className="hj-dm-row col">
              <div className="hj-dm-label"><span>字号</span><em>{dmPrefs.size}px</em></div>
              <input
                type="range" min={12} max={26} step={1} value={dmPrefs.size}
                onChange={e => setDmPrefs(p => ({ ...p, size: Math.round(e.currentTarget.valueAsNumber || p.size) }))}
                aria-label="弹幕字号"
              />
            </div>
            <div className="hj-dm-row col">
              <div className="hj-dm-label"><span>不透明度</span><em>{Math.round(dmPrefs.opacity * 100)}%</em></div>
              <input
                type="range" min={20} max={100} step={5} value={Math.round(dmPrefs.opacity * 100)}
                onChange={e => setDmPrefs(p => ({ ...p, opacity: Math.max(0.2, Math.min(1, (e.currentTarget.valueAsNumber || 90) / 100)) }))}
                aria-label="弹幕不透明度"
              />
            </div>
            <div className="hj-dm-row col">
              <span className="hj-dm-name">速度</span>
              <div className="hj-dm-opts">
                {([[0.7, "慢"], [1, "适中"], [1.4, "快"]] as const).map(([value, label]) => (
                  <button key={value} className={Math.abs(dmPrefs.speed - value) < 0.01 ? "on" : ""} onClick={() => setDmPrefs(p => ({ ...p, speed: value }))}>{label}</button>
                ))}
              </div>
            </div>
            <div className="hj-dm-row col">
              <span className="hj-dm-name">显示区域</span>
              <div className="hj-dm-opts">
                {([[0.25, "1/4 屏"], [0.5, "半屏"], [0.75, "3/4 屏"], [1, "全屏"]] as const).map(([value, label]) => (
                  <button key={value} className={Math.abs(dmPrefs.area - value) < 0.01 ? "on" : ""} onClick={() => setDmPrefs(p => ({ ...p, area: value }))}>{label}</button>
                ))}
              </div>
            </div>
            <div className="hj-dm-foot">
              <span>
                {!dmPrefs.enabled ? "弹幕已关闭"
                  : dmStatus === "loading" ? "正在加载弹幕…"
                  : dmStatus === "ready" ? `已加载 ${dmAllRef.current.length} 条弹幕`
                  : dmStatus === "empty" ? "这一集暂时还没有弹幕"
                  : dmStatus === "error" ? "弹幕加载失败"
                  : "播放时自动加载弹幕"}
              </span>
              {dmStatus === "error" && dmPrefs.enabled ? (
                <button onClick={() => { setDmStatus("loading"); setDmRetry(v => v + 1); }}>重试</button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

export default function HongjuPage({ active }: { active: boolean }) {
  const [section, setSection] = useState<Section>("feed");
  const [account, setAccount] = useState<hj.HongjuAccount | null>(null);
  const [accountError, setAccountError] = useState("");
  const [favorites, setFavorites] = useState<hj.HongjuFavorite[]>([]);
  const [favLoading, setFavLoading] = useState(false);
  const [favError, setFavError] = useState("");
  const [favVersion, setFavVersion] = useState(0);
  const [detailId, setDetailId] = useState("");
  const [detail, setDetail] = useState<hj.HongjuDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [player, setPlayer] = useState<{ detail: hj.HongjuDetail; index: number } | null>(null);
  const [favBusy, setFavBusy] = useState(false);
  const [toast, setToast] = useState("");
  const toastTimer = useRef<number | undefined>(undefined);
  const detailTicket = useRef(0);

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 2600);
  }, []);
  useEffect(() => () => { if (toastTimer.current) window.clearTimeout(toastTimer.current); }, []);

  const refreshAccount = useCallback(async () => {
    try {
      const acc = await hj.hongjuAccount();
      setAccount(acc);
      setAccountError("");
    } catch (e) {
      setAccountError(message(e, "无法读取红果账号"));
    }
  }, []);

  useEffect(() => { if (active) void refreshAccount(); }, [active, refreshAccount]);

  const signedIn = !!account?.signedIn;

  const loadFavorites = useCallback(async () => {
    setFavLoading(true);
    setFavError("");
    try {
      const data = await hj.hongjuFavorites();
      setFavorites(data.items ?? []);
    } catch (e) {
      setFavError(message(e, "收藏加载失败"));
    } finally {
      setFavLoading(false);
    }
  }, []);

  useEffect(() => {
    if (active) void loadFavorites();
  }, [active, signedIn, favVersion, loadFavorites]);

  const favoriteIds = useMemo(() => new Set(favorites.map(item => item.id)), [favorites]);

  const handleAccount = useCallback((next: hj.HongjuAccount) => {
    setAccount(next);
    setAccountError("");
    setFavVersion(v => v + 1);
  }, []);

  const openDetail = useCallback(async (id: string) => {
    const ticket = ++detailTicket.current;
    setDetailId(id);
    setDetail(null);
    setDetailError("");
    setDetailLoading(true);
    try {
      const data = await hj.hongjuDetail(id);
      if (ticket === detailTicket.current) setDetail(data);
    } catch (e) {
      if (ticket === detailTicket.current) setDetailError(message(e, "作品详情加载失败"));
    } finally {
      if (ticket === detailTicket.current) setDetailLoading(false);
    }
  }, []);

  const closeDetail = useCallback(() => {
    detailTicket.current++;
    setPlayer(null);
    setDetailId("");
    setDetail(null);
    setDetailError("");
    setDetailLoading(false);
  }, []);

  const toggleFavoriteById = useCallback(async (series: hj.HongjuSeries) => {
    const id = series?.id;
    if (!id) return;
    const add = !favoriteIds.has(id);
    setFavBusy(true);
    try {
      const data = await hj.hongjuFavoriteAdd(series, add);
      setFavorites(data.items ?? []);
      showToast(add ? "已收藏到本机" : "已取消收藏");
    } catch (e) {
      showToast(message(e, "收藏操作失败"));
    } finally {
      setFavBusy(false);
    }
  }, [favoriteIds, showToast]);

  const toggleFavorite = useCallback(async () => {
    if (!detail) return;
    await toggleFavoriteById(detail.series);
  }, [detail, toggleFavoriteById]);

  const goLogin = useCallback(() => {
    closeDetail();
    setSection("account");
  }, [closeDetail]);

  const sections: [Section, string][] = [["feed", "随心看"], ["search", "搜索"], ["favorites", "收藏"], ["account", "我的"]];
  const accountLabel = signedIn ? (account?.profile?.nickname || "已登录") : "未登录";

  if (section === "feed") {
    return (
      <div className="hj-page">
        <FeedExperience
          active={active}
          favoriteIds={favoriteIds}
          onToggleFavorite={series => toggleFavoriteById(series)}
          onSearch={() => setSection("search")}
          onFavorites={() => setSection("favorites")}
          onAccount={() => setSection("account")}
          onExit={() => setSection("search")}
        />
        {toast ? <div className="hj-toast" role="status">{toast}</div> : null}
      </div>
    );
  }

  return (
    <div className="hj-page">
      <header className="hj-head">
        <div className="hj-head-row">
          <div className="hj-brand">
            <h1>红剧</h1>
            <p>红果短剧 · 随心看</p>
          </div>
          <button className="hj-account-pill" onClick={() => setSection("account")} title="红果账号">
            <span className={signedIn ? "dot on" : "dot"} />
            {accountLabel}
          </button>
        </div>
        <nav className="hj-seg" aria-label="红剧栏目">
          {sections.map(([key, label]) => (
            <button key={key} className={section === key ? "on" : ""} onClick={() => setSection(key)} aria-current={section === key ? "page" : undefined}>{label}</button>
          ))}
        </nav>
      </header>
      <div className="hj-body">
        <div className="hj-panel" hidden={section !== "search"}><SearchPane openDetail={openDetail} /></div>
        <div className="hj-panel" hidden={section !== "favorites"}>
          <FavoritesPane account={account} items={favorites} loading={favLoading} error={favError} onRefresh={() => setFavVersion(v => v + 1)} onLogin={goLogin} openDetail={openDetail} />
        </div>
        <div className="hj-panel" hidden={section !== "account"}>
          <AccountPane account={account} error={accountError} onAccount={handleAccount} onRefresh={() => void refreshAccount()} />
        </div>
      </div>
      {detailId ? (
        <DetailOverlay
          detailId={detailId}
          detail={detail}
          loading={detailLoading}
          error={detailError}
          favorited={favoriteIds.has(detail?.series.id || detailId)}
          favBusy={favBusy}
          onBack={closeDetail}
          onRetry={() => void openDetail(detailId)}
          onPlay={(d, i) => setPlayer({ detail: d, index: i })}
          onToggleFavorite={() => void toggleFavorite()}
        />
      ) : null}
      {player ? (
        <PlayerOverlay
          detail={player.detail}
          index={player.index}
          onIndex={i => setPlayer({ detail: player.detail, index: i })}
          onClose={() => setPlayer(null)}
        />
      ) : null}
      {toast ? <div className="hj-toast" role="status">{toast}</div> : null}
    </div>
  );
}
