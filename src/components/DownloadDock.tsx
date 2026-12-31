import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DlTask, cancelDownload, clearFinishedDownloads, defaultDownloadDir, fmtBytes,
  getSavedDownloadDir, listDownloads, pauseDownload, pickDownloadDir, removeDownload,
  resumeDownload, revealDownload,
} from "../plugins/downloadManager";
import { IDownload, IClose, IPlayF, IPauseF, IRefresh } from "../icons";

const activeStates = new Set(["downloading", "paused", "converting"]);

/** 桌面端全局下载面板：显示进度/速度，支持暂停、继续、取消、自选保存目录。 */
export default function DownloadDock({ enabled }: { enabled: boolean }) {
  const [tasks, setTasks] = useState<DlTask[]>([]);
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState<string>(() => getSavedDownloadDir());
  const [err, setErr] = useState("");
  const speeds = useRef<Record<string, { r: number; t: number; v: number }>>({});
  const [speedTick, setSpeedTick] = useState(0);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    try {
      const list = await listDownloads();
      const now = performance.now();
      for (const t of list) {
        const prev = speeds.current[t.id];
        if (t.state === "downloading") {
          if (prev && now > prev.t) {
            const dv = Math.max(0, (t.received - prev.r) / ((now - prev.t) / 1000));
            prev.v = prev.v ? prev.v * 0.6 + dv * 0.4 : dv;
            prev.r = t.received; prev.t = now;
          } else if (!prev) {
            speeds.current[t.id] = { r: t.received, t: now, v: 0 };
          }
        }
      }
      setTasks(list);
      setSpeedTick((n) => n + 1);
    } catch { /* 非 Tauri 运行时忽略 */ }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 450);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    const onOpen = () => { setOpen(true); setErr(""); void refresh(); };
    const onDir = (e: Event) => { const d = (e as CustomEvent<string>).detail; if (d) setDir(d); };
    window.addEventListener("hgw-download-open", onOpen);
    window.addEventListener("hgw-download-dir", onDir as EventListener);
    return () => {
      window.removeEventListener("hgw-download-open", onOpen);
      window.removeEventListener("hgw-download-dir", onDir as EventListener);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const saved = getSavedDownloadDir();
    if (saved) { setDir(saved); return; }
    void defaultDownloadDir().then((d) => { if (alive && d) setDir(d); });
    return () => { alive = false; };
  }, [enabled]);

  const act = async (fn: () => Promise<unknown>) => {
    setErr("");
    try { await fn(); } catch (e) { setErr(String(e && typeof e === "object" && "message" in (e as object) ? (e as { message: string }).message : e)); }
    void refresh();
  };

  const changeDir = async () => {
    setErr("");
    const picked = await pickDownloadDir(dir);
    if (picked) { setDir(picked); window.dispatchEvent(new CustomEvent("hgw-download-dir", { detail: picked })); }
  };

  const clearedDir = async () => {
    try { localStorage.removeItem("hgw_download_dir"); } catch { /* ignore */ }
    const d = await defaultDownloadDir();
    setDir(d);
    window.dispatchEvent(new CustomEvent("hgw-download-dir", { detail: d }));
  };

  const activeCount = useMemo(() => tasks.filter((t) => activeStates.has(t.state)).length, [tasks]);
  const summary = useMemo(() => {
    const cur = tasks.find((t) => t.state === "downloading") || tasks.find((t) => t.state === "converting");
    if (!cur) return "";
    if (cur.state === "converting") return "转 MP4";
    const pct = cur.total > 0 ? Math.floor((cur.received / cur.total) * 100) : null;
    return pct === null ? fmtBytes(cur.received) : `${pct}%`;
  }, [tasks, speedTick]);

  if (!enabled) return null;

  if (!open) {
    if (!tasks.length) return null;
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="打开下载任务面板"
        style={{
          position: "fixed", top: 58, right: 16, zIndex: 95, display: "flex", alignItems: "center", gap: 8,
          height: 38, padding: "0 14px", borderRadius: 19, border: "1px solid rgba(255,255,255,.16)",
          background: "rgba(24,24,30,.92)", color: "#f3f4f6", fontSize: 12.5, cursor: "pointer",
          boxShadow: "0 8px 24px rgba(0,0,0,.35)", backdropFilter: "blur(8px)",
        }}
      >
        <IDownload size={16} />
        <span>{activeCount > 0 ? `下载中 ${activeCount}${summary ? ` · ${summary}` : ""}` : `下载任务 ${tasks.length}`}</span>
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-label="下载任务"
      style={{
        position: "fixed", top: 58, right: 16, zIndex: 95, width: 372, maxHeight: "72vh", display: "flex", flexDirection: "column",
        borderRadius: 14, border: "1px solid rgba(255,255,255,.14)", background: "rgba(20,20,26,.96)",
        color: "#e5e7eb", boxShadow: "0 18px 48px rgba(0,0,0,.5)", backdropFilter: "blur(10px)", overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "11px 12px 9px 14px", borderBottom: "1px solid rgba(255,255,255,.08)" }}>
        <IDownload size={17} />
        <strong style={{ fontSize: 13.5, fontWeight: 700 }}>下载任务</strong>
        <span style={{ fontSize: 11.5, color: "#9ca3af" }}>{activeCount > 0 ? `${activeCount} 个进行中` : `${tasks.length} 个`}</span>
        <button type="button" aria-label="关闭下载面板" onClick={() => setOpen(false)}
          style={{ marginLeft: "auto", width: 28, height: 28, borderRadius: 14, display: "grid", placeItems: "center", color: "#d1d5db", background: "transparent", cursor: "pointer" }}>
          <IClose size={16} />
        </button>
      </div>

      <div style={{ padding: "9px 14px", borderBottom: "1px solid rgba(255,255,255,.08)", fontSize: 11.5, lineHeight: 1.6 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "#9ca3af", flexShrink: 0 }}>保存到</span>
          <span title={dir} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "#f3f4f6" }}>{dir || "系统「下载」文件夹"}</span>
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
          <button type="button" onClick={() => void changeDir()}
            style={{ padding: "4px 10px", borderRadius: 8, background: "#6d28d9", color: "#fff", fontSize: 11.5, cursor: "pointer" }}>更改目录…</button>
          {getSavedDownloadDir() && (
            <button type="button" onClick={() => void clearedDir()}
              style={{ padding: "4px 10px", borderRadius: 8, background: "rgba(255,255,255,.08)", color: "#d1d5db", fontSize: 11.5, cursor: "pointer" }}>恢复默认</button>
          )}
          <span style={{ marginLeft: "auto", alignSelf: "center", color: "#6b7280" }}>新任务生效</span>
        </div>
      </div>

      {err && <div style={{ padding: "6px 14px", fontSize: 11.5, color: "#fca5a5", background: "rgba(220,38,38,.12)" }}>{err}</div>}

      <div style={{ overflowY: "auto", padding: "6px 10px 8px", display: "flex", flexDirection: "column", gap: 8 }}>
        {tasks.length === 0 && (
          <div style={{ padding: "22px 10px", textAlign: "center", color: "#9ca3af", fontSize: 12.5 }}>暂无下载任务。在播放器点击 ⬇ 即可开始下载。</div>
        )}
        {tasks.map((t) => {
          const pct = t.state === "done" ? 100
            : t.state === "converting" ? 97
            : t.total > 0 ? Math.min(100, Math.floor((t.received / t.total) * 100))
            : t.segmentsTotal > 0 ? Math.floor((t.segmentsDone / t.segmentsTotal) * 100)
            : 0;
          const speed = speeds.current[t.id]?.v || 0;
          const sub = (() => {
            if (t.state === "done") return t.note ? `已完成 · ${fmtBytes(t.received)} · ${t.note}` : `已完成 · ${fmtBytes(t.received)}`;
            if (t.state === "converting") return "正在转换为 MP4…";
            if (t.state === "error") return t.error || "下载失败";
            if (t.state === "paused") {
              if (t.total > 0) return `已暂停 · ${fmtBytes(t.received)} / ${fmtBytes(t.total)}（${pct}%）`;
              if (t.segmentsTotal > 0) return `已暂停 · 分片 ${t.segmentsDone}/${t.segmentsTotal}`;
              return `已暂停 · 已下载 ${fmtBytes(t.received)}`;
            }
            if (t.total > 0) return `${fmtBytes(t.received)} / ${fmtBytes(t.total)} · ${pct}%${speed > 0 ? ` · ${fmtBytes(speed)}/s` : ""}`;
            if (t.segmentsTotal > 0) return `分片 ${t.segmentsDone}/${t.segmentsTotal} · ${fmtBytes(t.received)}${speed > 0 ? ` · ${fmtBytes(speed)}/s` : ""}`;
            return `已下载 ${fmtBytes(t.received)}${speed > 0 ? ` · ${fmtBytes(speed)}/s` : ""}`;
          })();
          return (
            <div key={t.id} style={{ borderRadius: 10, border: "1px solid rgba(255,255,255,.09)", background: "rgba(255,255,255,.035)", padding: "9px 10px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                <span title={t.title} style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.title || t.filename}</span>
                {t.format.startsWith("hls") && <span style={{ fontSize: 10, padding: "1px 5px", borderRadius: 4, background: "rgba(109,40,217,.35)", color: "#ddd6fe", flexShrink: 0 }}>HLS→MP4</span>}
              </div>
              <div style={{ height: 5, borderRadius: 3, background: "rgba(255,255,255,.1)", overflow: "hidden", marginBottom: 5 }}>
                <div style={{
                  height: "100%", width: `${t.state === "downloading" && t.total === 0 && t.segmentsTotal === 0 ? 35 : pct}%`,
                  background: t.state === "error" ? "#dc2626" : t.state === "paused" ? "#f59e0b" : t.state === "done" ? "#16a34a" : t.state === "converting" ? "#0ea5e9" : "#7c3aed",
                  borderRadius: 3, transition: "width .25s linear",
                  opacity: t.state === "downloading" && t.total === 0 && t.segmentsTotal === 0 ? 0.6 : 1,
                }} />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 11, color: t.state === "error" ? "#fca5a5" : "#9ca3af", wordBreak: "break-all" }}>{sub}</span>
                <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                  {t.state === "downloading" && (
                    <button type="button" title="暂停" aria-label="暂停下载" onClick={() => void act(() => pauseDownload(t.id))}
                      style={btn("#374151")}><IPauseF size={13} /></button>
                  )}
                  {(t.state === "paused" || t.state === "error") && (
                    <button type="button" title={t.state === "error" ? "重试" : "继续"} aria-label={t.state === "error" ? "重试下载" : "继续下载"} onClick={() => void act(() => resumeDownload(t.id))}
                      style={btn("#2563eb")}>{t.state === "error" ? <IRefresh size={13} /> : <IPlayF size={13} />}</button>
                  )}
                  {t.state === "done" && (
                    <button type="button" title="打开所在文件夹" onClick={() => void act(() => revealDownload(t.path))}
                      style={btn("#374151", true)}><IFolderIcon />打开位置</button>
                  )}
                  {activeStates.has(t.state) && (
                    <button type="button" title="取消并删除未完成文件" aria-label="取消下载" onClick={() => void act(() => cancelDownload(t.id))}
                      style={btn("rgba(220,38,38,.25)", true)}>取消</button>
                  )}
                  {(t.state === "done" || t.state === "error") && (
                    <button type="button" title="从列表移除" aria-label="移除任务" onClick={() => void act(() => removeDownload(t.id))}
                      style={btn("transparent")}><IClose size={13} /></button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {tasks.some((t) => t.state === "done" || t.state === "error") && (
        <div style={{ padding: "7px 12px", borderTop: "1px solid rgba(255,255,255,.08)", display: "flex", justifyContent: "flex-end" }}>
          <button type="button" onClick={() => void act(() => clearFinishedDownloads())}
            style={{ fontSize: 11.5, color: "#9ca3af", padding: "3px 8px", borderRadius: 6, background: "transparent", cursor: "pointer" }}>清除已完成</button>
        </div>
      )}
    </div>
  );
}

function btn(bg: string, withText = false): React.CSSProperties {
  return {
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4,
    height: 26, minWidth: 26, padding: withText ? "0 9px" : 0, borderRadius: 7, background: bg, color: "#f9fafb",
    fontSize: 11.5, cursor: "pointer", border: "1px solid rgba(255,255,255,.08)",
  };
}

function IFolderIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
    </svg>
  );
}
