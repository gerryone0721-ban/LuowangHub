/* 原生 APP 与 Web 双端适配层 */
(function () {
  var isNative = typeof window.AndroidBridge !== 'undefined';
  window.__APP_NATIVE__ = isNative;
  var seq = 1;
  var pending = {};

  window.__nativeResolve = function (id, raw) {
    var fn = pending[id];
    if (!fn) return;
    delete pending[id];
    var data;
    try { data = JSON.parse(raw); } catch (e) { data = raw; }
    fn(data);
  };

  window.__syncMute = function (muted) {
    var btn = document.getElementById('btn-mute');
    if (btn) btn.textContent = muted ? '🔇' : '🔊';
    var v = document.getElementById('player');
    if (v) v.muted = muted;
  };

  window.nativeApi = {
    call: function (method, payload) {
      if (!isNative) return Promise.reject(new Error('not native'));
      return new Promise(function (resolve) {
        var id = 'c' + (seq++);
        pending[id] = resolve;
        try {
          window.AndroidBridge.call(method, JSON.stringify(payload || {}), id);
        } catch (e) {
          delete pending[id];
          resolve({ ok: false, error: String(e) });
        }
      });
    }
  };

  // Web 版才加载 hls.js；原生版由 ExoPlayer 处理 HLS
  if (!isNative) {
    var s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';
    document.head.appendChild(s);
  }
})();
