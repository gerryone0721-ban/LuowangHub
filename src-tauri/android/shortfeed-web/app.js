const $ = (id) => document.getElementById(id);

let config = { activeSourceId: null, sources: [] };
let items = [];
let index = 0;
let hls = null;
let editingId = null;
let nextUrl = '';
let loadingNext = false;
let playing = false;
let interactions = readInteractions();

const video = $('player');
const isNative = !!window.__APP_NATIVE__;

function readInteractions() {
  try { return JSON.parse(localStorage.getItem('shortfeed_interactions') || '{}') || {}; } catch (_) { return {}; }
}
function saveInteractions() {
  try { localStorage.setItem('shortfeed_interactions', JSON.stringify(interactions)); } catch (_) {}
}
function currentKey() {
  const it = items[index];
  return it ? (it.video + '|' + it.title) : '';
}

function apiGetLinks() {
  if (isNative) return window.nativeApi.call('getLinks').then((r) => (typeof r === 'string' ? JSON.parse(r) : r));
  return fetch('/api/links').then((r) => r.json());
}
function apiSaveLinks(cfg) {
  if (isNative) return window.nativeApi.call('saveLinks', cfg);
  return fetch('/api/links', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  }).then((r) => { if (!r.ok) throw new Error('保存失败'); });
}
function apiProxy(payload) {
  if (isNative) return window.nativeApi.call('proxy', payload);
  return fetch('/api/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then((r) => r.json());
}

function activeSource() {
  return config.sources.find((s) => s.id === config.activeSourceId) || config.sources.find((s) => s.enabled) || null;
}

function switchView(name) {
  playing = false;
  hls && hls.destroy && (hls = null);
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (isNative) window.nativeApi.call('stopVideo');
  $('view-feed').classList.toggle('active', name === 'feed');
  $('view-admin').classList.toggle('active', name === 'admin');
  $('tab-feed').classList.toggle('active', name === 'feed');
  $('tab-admin').classList.toggle('active', name === 'admin');
  if (name === 'feed' && items.length) renderCurrent();
}

async function loadConfig() {
  config = await apiGetLinks();
  if (!config || !Array.isArray(config.sources)) config = { activeSourceId: null, sources: [] };
  renderSources();
  renderCurrentSourceLabel();
}

async function saveConfig() {
  await apiSaveLinks(config);
}

function renderCurrentSourceLabel() {
  const s = activeSource();
  $('current-source').textContent = s ? `当前链接：${s.name} · ${s.url}` : '未选择启用链接';
}

function renderSources() {
  const box = $('source-list');
  box.innerHTML = '';
  if (!config.sources.length) {
    box.innerHTML = '<div class="hint">暂无链接，请在下方新增。</div>';
    return;
  }
  config.sources.forEach((s) => {
    const el = document.createElement('div');
    el.className = 'src-item' + (s.id === config.activeSourceId ? ' active' : '');
    const tag = s.enabled ? '<span class="tag on">已启用</span>' : '<span class="tag">未启用</span>';
    const active = s.id === config.activeSourceId ? '<span class="tag">当前使用</span>' : '';
    el.innerHTML = `
      <div class="src-top">
        <span class="src-name">${escapeHtml(s.name)}</span>
        ${tag}${active}
        <span class="tag">${escapeHtml(s.method || 'GET')}</span>
      </div>
      <div class="src-url">${escapeHtml(s.url)}</div>
      ${s.note ? `<div class="src-note">${escapeHtml(s.note)}</div>` : ''}
      <div class="src-actions">
        <button data-act="use" data-id="${s.id}">设为当前</button>
        <button data-act="toggle" data-id="${s.id}">${s.enabled ? '停用' : '启用'}</button>
        <button data-act="test" data-id="${s.id}">测试</button>
        <button data-act="edit" data-id="${s.id}">编辑</button>
        <button data-act="del" data-id="${s.id}">删除</button>
      </div>`;
    box.appendChild(el);
  });
  box.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => onSourceAction(btn.dataset.act, btn.dataset.id));
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function onSourceAction(act, id) {
  const s = config.sources.find((x) => x.id === id);
  if (!s) return;
  if (act === 'use') {
    config.activeSourceId = id;
    s.enabled = true;
    await saveConfig();
    renderSources();
    renderCurrentSourceLabel();
    $('form-msg').textContent = `已切换当前链接：${s.name}`;
  } else if (act === 'toggle') {
    s.enabled = !s.enabled;
    if (s.enabled) config.activeSourceId = id;
    await saveConfig();
    renderSources();
    renderCurrentSourceLabel();
  } else if (act === 'del') {
    if (!confirm(`删除链接「${s.name}」？`)) return;
    config.sources = config.sources.filter((x) => x.id !== id);
    if (config.activeSourceId === id) config.activeSourceId = config.sources[0]?.id || null;
    await saveConfig();
    renderSources();
    renderCurrentSourceLabel();
  } else if (act === 'edit') {
    fillForm(s);
  } else if (act === 'test') {
    await testSource(s);
  }
}

function fillForm(s) {
  editingId = s.id;
  $('form-title').textContent = `编辑链接：${s.name}`;
  $('btn-submit').textContent = '保存修改';
  $('btn-cancel-edit').classList.remove('hidden');
  $('f-name').value = s.name || '';
  $('f-url').value = s.url || '';
  $('f-method').value = s.method || 'GET';
  $('f-list').value = s.maps?.listPath || 'data';
  $('f-video').value = (s.maps?.videoPaths || []).join(',');
  $('f-cover').value = (s.maps?.coverPaths || []).join(',');
  $('f-title').value = (s.maps?.titlePaths || []).join(',');
  $('f-next').value = s.maps?.nextPagePath || '';
  $('f-headers').value = s.headers ? JSON.stringify(s.headers, null, 2) : '';
  $('f-note').value = s.note || '';
  $('view-admin').scrollIntoView({ behavior: 'smooth' });
}

function clearForm() {
  editingId = null;
  $('form-title').textContent = '新增链接';
  $('btn-submit').textContent = '添加链接';
  $('btn-cancel-edit').classList.add('hidden');
  ['f-name', 'f-url', 'f-headers', 'f-note', 'f-next'].forEach((k) => ($(k).value = ''));
  $('f-method').value = 'GET';
  $('f-list').value = 'data';
  $('f-video').value = 'definitionURL,definitionurl,url,video_url,download_url,preview_mp4';
  $('f-cover').value = 'cover,coverUrl,cover_small,image,imageUrl';
  $('f-title').value = 'title,name,jp_title';
  $('form-msg').textContent = '';
}

async function submitForm() {
  const name = $('f-name').value.trim();
  const url = $('f-url').value.trim();
  if (!name || !url) {
    $('form-msg').textContent = '名称和完整链接为必填';
    return;
  }
  let headers = {};
  try {
    headers = $('f-headers').value.trim() ? JSON.parse($('f-headers').value) : {};
  } catch (e) {
    $('form-msg').textContent = '请求头不是合法 JSON';
    return;
  }
  const split = (v) => v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
  const obj = {
    id: editingId || 'src-' + Date.now().toString(36),
    name,
    url,
    method: $('f-method').value,
    enabled: true,
    headers,
    maps: {
      listPath: $('f-list').value.trim(),
      videoPaths: split($('f-video').value),
      coverPaths: split($('f-cover').value),
      titlePaths: split($('f-title').value),
      nextPagePath: $('f-next').value.trim(),
    },
    note: $('f-note').value.trim(),
  };
  if (editingId) {
    const i = config.sources.findIndex((x) => x.id === editingId);
    if (i >= 0) config.sources[i] = obj;
  } else {
    config.sources.push(obj);
  }
  config.activeSourceId = obj.id;
  await saveConfig();
  renderSources();
  renderCurrentSourceLabel();
  clearForm();
  $('form-msg').textContent = '已保存并设为当前链接';
}

async function testSource(s) {
  const out = $('test-output');
  out.textContent = '请求中：' + s.url;
  try {
    const data = await apiProxy({ url: s.url, method: s.method || 'GET', headers: s.headers || {} });
    if (!data.ok) {
      out.textContent = `请求失败\nHTTP: ${data.status || '-'}\nError: ${data.error}\nBody: ${(data.body || '').slice(0, 800)}`;
      return;
    }
    let pretty = data.body;
    try { pretty = JSON.stringify(JSON.parse(data.body), null, 2); } catch (e) {}
    out.textContent = `状态: ${data.status} · 耗时: ${data.elapsedMs}ms · 类型: ${data.contentType}\n最终地址: ${data.finalUrl}\n\n响应内容（前 4000 字）：\n${pretty.slice(0, 4000)}`;
  } catch (e) {
    out.textContent = '测试异常：' + e.message;
  }
}

function getByPath(obj, path) {
  if (!path) return obj;
  return String(path).split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function firstField(obj, paths) {
  for (const p of paths || []) {
    const v = getByPath(obj, p);
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

function parseItems(data, maps) {
  let parsed = data;
  if (typeof data === 'string') {
    try { parsed = JSON.parse(data); } catch (e) { parsed = data; }
  }
  if (typeof parsed === 'string' && /^https?:\/\//.test(parsed.trim())) {
    return { items: [{ video: parsed.trim(), cover: '', title: '单条视频', raw: {} }], nextUrl: '' };
  }
  if (!parsed || typeof parsed !== 'object') return { items: [], nextUrl: '' };
  let list = getByPath(parsed, maps?.listPath);
  if (!Array.isArray(list)) {
    list = parsed.data || parsed.items || parsed.list || parsed.videos || parsed.results;
  }
  const rawNext = firstField(parsed, [maps?.nextPagePath, 'next_page', 'nextPage', 'next']);
  const nextUrl = /^https?:\/\//i.test(rawNext) ? rawNext : '';
  if (!Array.isArray(list)) return { items: [], nextUrl };
  const items = list.map((row, i) => {
    if (typeof row === 'string' && /^https?:\/\//.test(row.trim())) {
      return { video: row.trim(), cover: '', title: `视频 ${i + 1}`, raw: {} };
    }
    return {
      video: firstField(row, maps?.videoPaths),
      cover: firstField(row, maps?.coverPaths),
      title: firstField(row, maps?.titlePaths) || `视频 ${i + 1}`,
      raw: row && typeof row === 'object' ? row : {},
    };
  }).filter((x) => x.video);
  return { items, nextUrl };
}

function showFeedError(msg) {
  playing = false;
  if (isNative) window.nativeApi.call('stopVideo');
  $('feed-empty').classList.add('hidden');
  $('feed-error').classList.remove('hidden');
  $('err-detail').textContent = msg;
}

function syncLikeButtons(on) {
  $('btn-like').classList.toggle('on', !!on);
}
function syncFavButtons(on) {
  $('btn-fav').classList.toggle('on', !!on);
}

function playVideo(url, title, source, cover) {
  if (isNative) {
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (!url) { window.nativeApi.call('stopVideo'); return; }
    window.nativeApi.call('playVideo', { url, title: title || '', source: source || '', cover: cover || '' });
    return;
  }
  if (hls) { hls.destroy(); hls = null; }
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (!url) return;
  const isHls = /\.m3u8(\?|$)/i.test(url);
  if (isHls && window.Hls && Hls.isSupported()) {
    hls = new Hls();
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (d.fatal) showFeedError('HLS 播放失败：' + (d.details || d.type));
    });
  } else {
    video.src = url;
    video.play().catch(() => {});
  }
}

function renderCurrent() {
  const n = items.length;
  $('feed-status').textContent = `当前 ${n ? index + 1 : 0} / ${n}`;
  if (!n) {
    $('feed-empty').classList.remove('hidden');
    $('feed-error').classList.add('hidden');
    $('video-title').textContent = '';
    $('video-meta').textContent = '';
    return;
  }
  const it = items[index];
  $('feed-empty').classList.add('hidden');
  $('feed-error').classList.add('hidden');
  $('video-title').textContent = it.title;
  const src = it.raw?.domain ? `线路 ${it.raw.domain}` : (activeSource()?.name || '上下滑动切换视频');
  $('video-meta').textContent = src;
  $('cover').style.backgroundImage = it.cover ? `url("${it.cover.replace(/"/g, '%22')}")` : '';
  const st = interactions[currentKey()] || {};
  syncLikeButtons(st.liked);
  syncFavButtons(st.favorited);
  if (isNative) window.nativeApi.call('setInteractions', { liked: !!st.liked, favorited: !!st.favorited });
  playing = true;
  playVideo(it.video, it.title, src, it.cover);
  if (n - index <= 2) maybeLoadNext();
}

async function maybeLoadNext() {
  if (loadingNext || !nextUrl || !/^https?:\/\//i.test(nextUrl)) return;
  loadingNext = true;
  const url = nextUrl;
  nextUrl = '';
  try {
    const s = activeSource();
    const data = await apiProxy({ url, method: s?.method || 'GET', headers: s?.headers || {} });
    if (data.ok) {
      const parsed = parseItems(data.body, s?.maps);
      const seen = new Set(items.map((x) => x.video));
      const added = parsed.items.filter((x) => !seen.has(x.video));
      items = items.concat(added);
      nextUrl = parsed.nextUrl;
      $('feed-status').textContent = `当前 ${index + 1} / ${items.length}`;
    }
  } catch (_) {}
  finally { loadingNext = false; }
}

async function loadFeed(append = false) {
  const s = activeSource();
  if (!s) {
    showFeedError('没有启用的链接，请到「后台管理」新增或启用一条。');
    return;
  }
  renderCurrentSourceLabel();
  $('feed-empty').classList.remove('hidden');
  $('feed-error').classList.add('hidden');
  try {
    const data = await apiProxy({ url: s.url, method: s.method || 'GET', headers: s.headers || {} });
    if (!data.ok) {
      showFeedError(`HTTP ${data.status || '-'} · ${data.error || ''}\n${(data.body || '').slice(0, 600)}`);
      return;
    }
    const parsed = parseItems(data.body, s.maps);
    if (!parsed.items.length && !append) {
      showFeedError(`响应中未解析出视频地址。\n请到「后台管理」点「测试」查看响应，再修改视频字段映射。\n响应预览：${data.body.slice(0, 400)}`);
      return;
    }
    if (append) {
      const seen = new Set(items.map((x) => x.video));
      items = items.concat(parsed.items.filter((x) => !seen.has(x.video)));
      nextUrl = parsed.nextUrl;
      $('feed-status').textContent = `当前 ${index + 1} / ${items.length}`;
    } else {
      items = parsed.items;
      index = 0;
      nextUrl = parsed.nextUrl;
      renderCurrent();
    }
  } catch (e) {
    showFeedError('请求异常：' + e.message);
  }
}

function step(delta) {
  if (!items.length) return;
  index = (index + delta + items.length) % items.length;
  renderCurrent();
}

function noteInteraction(kind, value) {
  const k = currentKey();
  if (!k) return;
  const st = interactions[k] || { liked: false, favorited: false };
  st[kind] = !!value;
  interactions[k] = st;
  saveInteractions();
}

// 原生层回调钩子
window.__shortfeedStep = step;
window.__shortfeedSwitchView = switchView;
window.__shortfeedIsAdmin = () => $('view-admin').classList.contains('active');
window.__shortfeedReload = () => loadFeed(false);
window.__shortfeedShowEmpty = () => {
  playing = false;
  items = [];
  index = 0;
  nextUrl = '';
  $('feed-status').textContent = '当前 0 / 0';
  $('feed-empty').classList.remove('hidden');
  $('feed-error').classList.add('hidden');
  $('video-title').textContent = '';
  $('video-meta').textContent = '';
};
window.__shortfeedNote = noteInteraction;
window.__nativeStopped = () => {
  playing = false;
  video.pause();
  video.removeAttribute('src');
  video.load();
};
window.__nativeReady = () => {
  $('feed-empty').classList.add('hidden');
  $('feed-error').classList.add('hidden');
};
window.__nativeError = (msg) => showFeedError('播放失败：' + msg);
window.__nativeProgress = (cur, dur) => {
  if (dur) $('progress-bar').style.width = (cur / dur * 100) + '%';
};
window.__syncLike = syncLikeButtons;
window.__syncFav = syncFavButtons;

$('tab-feed').addEventListener('click', () => switchView('feed'));
$('tab-admin').addEventListener('click', () => switchView('admin'));
$('btn-goto-admin').addEventListener('click', () => switchView('admin'));
$('btn-refresh').addEventListener('click', () => loadFeed(false));
$('btn-empty-load').addEventListener('click', () => loadFeed(false));
$('btn-retry').addEventListener('click', () => loadFeed(false));
$('btn-err-admin').addEventListener('click', () => switchView('admin'));
$('btn-prev').addEventListener('click', () => step(-1));
$('btn-next').addEventListener('click', () => step(1));
$('btn-submit').addEventListener('click', submitForm);
$('btn-cancel-edit').addEventListener('click', clearForm);
$('btn-save').addEventListener('click', async () => {
  await saveConfig();
  $('form-msg').textContent = '配置已保存到本机';
});
$('btn-export').addEventListener('click', async () => {
  if (isNative) {
    await window.nativeApi.call('exportConfig');
    return;
  }
  const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'links.json';
  a.click();
});
$('btn-legacy').addEventListener('click', async () => {
  if (isNative) await window.nativeApi.call('openLegacyHome');
  else alert('原插件首页仅在原生 APP 中可用');
});
$('btn-like').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  syncLikeButtons(on);
  noteInteraction('liked', on);
  if (isNative) window.nativeApi.call('setInteractions', { liked: on, favorited: $('btn-fav').classList.contains('on') });
});
$('btn-fav').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  syncFavButtons(on);
  noteInteraction('favorited', on);
  if (isNative) window.nativeApi.call('setInteractions', { liked: $('btn-like').classList.contains('on'), favorited: on });
});
$('btn-mute').addEventListener('click', async (e) => {
  if (isNative) {
    const r = await window.nativeApi.call('toggleMute');
    e.currentTarget.textContent = r.muted ? '🔇' : '🔊';
    return;
  }
  video.muted = !video.muted;
  e.currentTarget.textContent = video.muted ? '🔇' : '🔊';
  if (!video.muted) video.play().catch(() => {});
});
video.addEventListener('timeupdate', () => {
  if (video.duration) $('progress-bar').style.width = (video.currentTime / video.duration * 100) + '%';
});
$('feed-stage').addEventListener('wheel', (e) => {
  e.preventDefault();
  step(e.deltaY > 0 ? 1 : -1);
}, { passive: false });
let touchY = null;
$('feed-stage').addEventListener('touchstart', (e) => { touchY = e.touches[0].clientY; }, { passive: true });
$('feed-stage').addEventListener('touchend', (e) => {
  if (touchY == null) return;
  const dy = touchY - e.changedTouches[0].clientY;
  if (Math.abs(dy) > 50) step(dy > 0 ? 1 : -1);
  touchY = null;
});
window.addEventListener('keydown', (e) => {
  if (!$('view-feed').classList.contains('active')) return;
  if (e.key === 'ArrowDown') step(1);
  if (e.key === 'ArrowUp') step(-1);
});

// 冷启动不自动请求任何外部链接：由使用者主动点「重新拉取」或「测试」触发
loadConfig().then(() => renderCurrent());
