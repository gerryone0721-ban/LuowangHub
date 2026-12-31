import { useEffect, useState } from "react";
import { IBack } from "../icons";
import { isMobile } from "../environment";
import {
  activeSource, exportConfigNative, getLinks, parseFeed, proxy, resolvePageUrl, saveLinks,
  type ShortFeedConfig, type ShortFeedSource,
} from "./shortfeedApi";

const blankSource = (): ShortFeedSource => ({
  id: "", name: "", enabled: true, url: "", method: "GET", headers: {},
  maps: {
    listPath: "data",
    videoPaths: ["definitionURL", "definitionurl", "url", "video_url", "download_url", "preview_mp4"],
    coverPaths: ["cover", "coverUrl", "cover_small", "image", "imageUrl"],
    titlePaths: ["title", "name", "jp_title"],
    nextPagePath: "",
  },
  note: "",
});

const split = (v: string) => v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);

export default function ShortFeedLinks({ onBack }: { onBack: () => void }) {
  const [config, setConfig] = useState<ShortFeedConfig>({ activeSourceId: null, sources: [] });
  const [form, setForm] = useState<ShortFeedSource>(blankSource());
  const [headersText, setHeadersText] = useState("{}");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [testOutput, setTestOutput] = useState("尚未测试");

  useEffect(() => {
    void getLinks().then((cfg) => setConfig(cfg)).catch((e) => setError(String(e)));
  }, []);

  const persist = async (next: ShortFeedConfig) => {
    setConfig(next);
    await saveLinks(next);
  };

  const onAction = async (act: string, s: ShortFeedSource) => {
    setError("");
    if (act === "use") {
      const next: ShortFeedConfig = {
        ...config,
        activeSourceId: s.id,
        sources: config.sources.map((x) => x.id === s.id ? { ...x, enabled: true } : x),
      };
      await persist(next);
      setMessage(`已切换当前链接：${s.name}`);
    } else if (act === "toggle") {
      const enabled = !s.enabled;
      const sources = config.sources.map((x) => x.id === s.id ? { ...x, enabled } : x);
      await persist({ ...config, sources, activeSourceId: enabled ? s.id : config.activeSourceId });
      setMessage(enabled ? `已启用：${s.name}` : `已停用：${s.name}`);
    } else if (act === "del") {
      if (!window.confirm(`删除链接「${s.name}」？`)) return;
      const sources = config.sources.filter((x) => x.id !== s.id);
      await persist({
        ...config,
        sources,
        activeSourceId: config.activeSourceId === s.id ? (sources[0]?.id || null) : config.activeSourceId,
      });
      setMessage(`已删除：${s.name}`);
    } else if (act === "edit") {
      setEditingId(s.id);
      setForm({ ...s, headers: { ...(s.headers || {}) }, maps: { ...(s.maps || {}) } });
      setHeadersText(JSON.stringify(s.headers || {}, null, 2));
      setMessage("");
    } else if (act === "test") {
      await runTest(s);
    }
  };

  const runTest = async (s: ShortFeedSource) => {
    const testUrl = resolvePageUrl(s.url, 1);
    setTestOutput(`请求中：${testUrl}`);
    try {
      const data = await proxy({ url: testUrl, method: s.method || "GET", headers: s.headers || {} });
      if (!data.ok) {
        const challenge = /Just a moment|challenges\.cloudflare\.com|cf-chl|Attention Required/i.test(data.body || "");
        const hint = challenge
          ? "\n提示：源站返回了 Cloudflare 人机校验页（桌面端已先补齐浏览器请求头，再自动切换系统 curl 通道重试）。\n若此处仍失败，多为源站临时风控或本机网络环境（代理/节点）触发，稍后再试或在浏览器打开源站通过验证后再试。"
          : "";
        setTestOutput(`请求失败\nHTTP: ${data.status || "-"}\nError: ${data.error}\nBody: ${(data.body || "").slice(0, 800)}${hint}`);
        return;
      }
      let pretty = data.body;
      let topFields = "";
      try {
        const json = JSON.parse(data.body);
        pretty = JSON.stringify(json, null, 2);
        topFields = Array.isArray(json) ? `[数组 ${json.length} 项]`
          : (json && typeof json === "object" ? Object.keys(json).join(", ") : "");
      } catch { /* keep raw */ }
      const feed = parseFeed(data.body, s.maps, testUrl);
      const preview = feed.items.slice(0, 5).map((x, i) => `${i + 1}. ${x.title} → ${x.video}`).join("\n");
      const pageHint = feed.nextUrl
        ? ` · 下一页：${feed.nextUrl}`
        : (/\{\{?page\}?\}/i.test(s.url) ? " · 下一页：按 {page} 模板递增" : " · 未识别下一页字段（链接可写 {page} 启用自动翻页）");
      setTestOutput(
        `状态: ${data.status} · 耗时: ${data.elapsedMs}ms · 类型: ${data.contentType}\n` +
        `最终地址: ${data.finalUrl}\n` +
        (topFields ? `顶层字段: ${topFields}\n` : "") + "\n" +
        `解析结果：${feed.items.length} 条视频${pageHint}\n` +
        `${preview || "（未解析出视频地址，请检查列表路径与视频字段映射）"}\n\n` +
        `响应内容（前 4000 字）：\n${pretty.slice(0, 4000)}`
      );
    } catch (e) {
      setTestOutput("测试异常：" + String(e));
    }
  };

  const submit = async () => {
    if (!form.name.trim() || !form.url.trim()) { setMessage("名称和完整链接为必填"); return; }
    let headers: Record<string, string>;
    try { headers = JSON.parse(headersText.trim() || "{}"); }
    catch { setMessage("请求头不是合法 JSON"); return; }
    const obj: ShortFeedSource = {
      id: editingId || "src-" + Date.now().toString(36),
      name: form.name.trim(),
      url: form.url.trim(),
      method: form.method || "GET",
      enabled: true,
      headers,
      maps: {
        listPath: form.maps?.listPath || "",
        videoPaths: split((form.maps?.videoPaths || []).join(",")),
        coverPaths: split((form.maps?.coverPaths || []).join(",")),
        titlePaths: split((form.maps?.titlePaths || []).join(",")),
        nextPagePath: form.maps?.nextPagePath || "",
      },
      note: form.note || "",
    };
    const sources = editingId
      ? config.sources.map((x) => x.id === editingId ? obj : x)
      : [...config.sources, obj];
    await persist({ ...config, sources, activeSourceId: obj.id });
    setEditingId(null);
    setForm(blankSource());
    setHeadersText("{}");
    setMessage("已保存并设为当前链接");
  };

  const importConfig = async (file?: File) => {
    if (!file) return;
    try {
      const obj = JSON.parse(await file.text());
      const raw = Array.isArray(obj) ? obj : obj?.sources;
      if (!Array.isArray(raw) || !raw.length) { setMessage("文件不是合法的 links.json 配置"); return; }
      const sources: ShortFeedSource[] = raw.map((s: Record<string, unknown>, i: number) => {
        const m = (s.maps && typeof s.maps === "object" ? s.maps : {}) as Record<string, unknown>;
        const strArr = (v: unknown) => Array.isArray(v) ? v.map(String) : [];
        return {
          id: String(s.id || `src-${i}`),
          name: String(s.name || s.id || `链接 ${i + 1}`),
          enabled: s.enabled !== false,
          url: String(s.url || ""),
          method: String(s.method || "GET"),
          headers: s.headers && typeof s.headers === "object" ? s.headers as Record<string, string> : {},
          maps: {
            listPath: String(m.listPath || ""),
            videoPaths: strArr(m.videoPaths),
            coverPaths: strArr(m.coverPaths),
            titlePaths: strArr(m.titlePaths),
            nextPagePath: String(m.nextPagePath || ""),
          },
          note: String(s.note || ""),
        };
      }).filter((s) => s.url);
      if (!sources.length) { setMessage("文件中没有带 url 的链接"); return; }
      const activeId = obj?.activeSourceId && sources.some((s) => s.id === obj.activeSourceId)
        ? String(obj.activeSourceId) : sources[0].id;
      await persist({ activeSourceId: activeId, sources });
      setMessage(`已导入 ${sources.length} 条链接，当前：${sources.find((s) => s.id === activeId)?.name || ""}`);
    } catch (e) {
      setMessage("导入失败：" + String(e));
    }
  };

  const current = activeSource(config);
  const field = (label: string, key: keyof ShortFeedSource, value: string, placeholder = "") => (
    <label className="sf-field">{label}
      <input value={value} placeholder={placeholder} onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))} />
    </label>
  );

  return <div className="absolute inset-0 bg-bg flex flex-col" style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0 }}>
    <header className="flex items-center gap-2 px-3 py-3 shrink-0" style={{ borderBottom: "1px solid var(--p-line, rgba(128,128,128,.2))" }}>
      <button onClick={onBack} aria-label="返回" className="w-9 h-9 rounded-full flex items-center justify-center pressable"><IBack size={20} /></button>
      <div>
        <h1 className="text-[16px] font-bold text-on">短视频链接后台</h1>
        <p className="text-[11px] text-mut">配置保存在本机，启动时不自动请求任何外部链接</p>
      </div>
    </header>
    <div className="flex-1 min-h-0 overflow-auto px-4 py-4 space-y-4">
      <div className="rounded-xl p-3 text-[12px]" style={{ background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", lineHeight: 1.6 }}>
        链接与字段映射由使用者自行配置并自行承担合规责任；本工具不含任何站点专用解析、鉴权绕过或签名逻辑。
      </div>
      {error && <div className="rounded-lg p-3 text-[12px]" style={{ background: "#fee2e2", color: "#991b1b" }}>{error}</div>}
      <div className="text-[12px] text-mut">当前链接：{current ? `${current.name} · ${current.url}` : "未选择启用链接"}</div>

      <section className="rounded-xl p-4 space-y-3" style={{ background: "var(--p-s1, #fff)", border: "1px solid var(--p-line, rgba(128,128,128,.2))" }}>
        <h2 className="text-[14px] font-semibold text-on">已配置链接</h2>
        {!config.sources.length && <p className="text-[12px] text-mut">暂无链接，请在下方新增。</p>}
        {config.sources.map((s) => <div key={s.id} className="rounded-lg p-3" style={{ border: s.id === config.activeSourceId ? "1px solid #6d28d9" : "1px solid var(--p-line, rgba(128,128,128,.2))", background: s.id === config.activeSourceId ? "rgba(109,40,217,.06)" : "transparent" }}>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[13px] font-semibold text-on">{s.name}</span>
            <span className="sf-tag">{s.enabled ? "已启用" : "未启用"}</span>
            {s.id === config.activeSourceId && <span className="sf-tag">当前使用</span>}
            <span className="sf-tag">{s.method || "GET"}</span>
          </div>
          <div className="text-[12px] mt-1 break-all" style={{ color: "#6d28d9" }}>{s.url}</div>
          {s.note && <div className="text-[11px] text-mut mt-1">{s.note}</div>}
          <div className="flex gap-2 flex-wrap mt-2">
            {([["use", "设为当前"], ["toggle", s.enabled ? "停用" : "启用"], ["test", "测试"], ["edit", "编辑"], ["del", "删除"]] as const).map(([act, label]) =>
              <button key={act} onClick={() => void onAction(act, s)} className="sf-btn">{label}</button>)}
          </div>
        </div>)}
      </section>

      <section className="rounded-xl p-4 space-y-3" style={{ background: "var(--p-s1, #fff)", border: "1px solid var(--p-line, rgba(128,128,128,.2))" }}>
        <h2 className="text-[14px] font-semibold text-on">{editingId ? "编辑链接" : "新增链接"}</h2>
        <div className="sf-grid">
          {field("名称", "name", form.name, "例如：我的视频源")}
          {field("完整链接", "url", form.url, "https://example.com/api/v1/short（可写 {page} 自动翻页）")}
          <label className="sf-field">请求方法<select value={form.method || "GET"} onChange={(e) => setForm((p) => ({ ...p, method: e.target.value }))}><option>GET</option><option>POST</option></select></label>
          <label className="sf-field">列表字段路径<input value={form.maps?.listPath || ""} placeholder="data / items / 留空表示根数组" onChange={(e) => setForm((p) => ({ ...p, maps: { ...p.maps, listPath: e.target.value } }))} /></label>
          <label className="sf-field">视频地址候选字段（逗号分隔）<input value={(form.maps?.videoPaths || []).join(",")} onChange={(e) => setForm((p) => ({ ...p, maps: { ...p.maps, videoPaths: split(e.target.value) } }))} /></label>
          <label className="sf-field">封面候选字段<input value={(form.maps?.coverPaths || []).join(",")} onChange={(e) => setForm((p) => ({ ...p, maps: { ...p.maps, coverPaths: split(e.target.value) } }))} /></label>
          <label className="sf-field">标题候选字段<input value={(form.maps?.titlePaths || []).join(",")} onChange={(e) => setForm((p) => ({ ...p, maps: { ...p.maps, titlePaths: split(e.target.value) } }))} /></label>
          <label className="sf-field">下一页字段路径（可选）<input value={form.maps?.nextPagePath || ""} placeholder="例如：next_page" onChange={(e) => setForm((p) => ({ ...p, maps: { ...p.maps, nextPagePath: e.target.value } }))} /></label>
          <label className="sf-field sf-full">请求头（JSON，可选）<textarea rows={2} value={headersText} placeholder='{"Accept":"application/json"}' onChange={(e) => setHeadersText(e.target.value)} /></label>
          <label className="sf-field sf-full">备注<textarea rows={2} value={form.note || ""} onChange={(e) => setForm((p) => ({ ...p, note: e.target.value }))} /></label>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button onClick={() => void submit()} className="px-4 py-2 rounded-lg text-[12px] text-white" style={{ background: "#6d28d9" }}>{editingId ? "保存修改" : "添加链接"}</button>
          {editingId && <button onClick={() => { setEditingId(null); setForm(blankSource()); }} className="sf-btn">取消编辑</button>}
          <button onClick={() => void saveLinks(config).then(() => setMessage("配置已保存到本机"))} className="sf-btn">保存配置</button>
          <button onClick={() => void exportConfigNative().then((p) => setMessage(p ? `已导出：${p}` : "已导出"))} className="sf-btn">导出 JSON</button>
          <label className="sf-btn" style={{ cursor: "pointer" }}>导入 links.json
            <input type="file" accept=".json,application/json" style={{ display: "none" }}
              onChange={(e) => { void importConfig(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
          <span className="text-[12px]" style={{ color: "#059669" }}>{message}</span>
        </div>
      </section>

      <section className="rounded-xl p-4" style={{ background: "var(--p-s1, #fff)", border: "1px solid var(--p-line, rgba(128,128,128,.2))" }}>
        <h2 className="text-[14px] font-semibold text-on mb-2">响应测试器 <span className="text-[11px] text-mut">（点某条链接的「测试」，查看真实响应后再模仿修改字段）</span></h2>
        <pre className="rounded-lg p-3 text-[11px] overflow-auto max-h-[320px] whitespace-pre-wrap break-all" style={{ background: "#111827", color: "#d1d5db", lineHeight: 1.5 }}>{testOutput}</pre>
      </section>
    </div>
  </div>;
}
