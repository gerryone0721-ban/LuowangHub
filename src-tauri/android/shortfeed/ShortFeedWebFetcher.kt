package com.hghub.player.shortfeed

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.net.URI
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * 短视频源被 Cloudflare 人机验证拦截时过验证：
 *
 * 第一步（自动）：复用 App 内一个 1×1 透明、不可点的真实 WebView（Chromium 内核，与用户浏览器
 * 同一套 JS/指纹环境）打开源站，让源站下发的「Just a moment…」托管挑战在真实浏览器环境里自行
 * 执行通过；拿到 clearance Cookie 后，不再回到 OkHttp，而是直接在这个同源页面里用 XHR 把接口
 * 数据取回来。验证结果（Cookie）由系统 WebView 的 CookieManager 持久保存，本进程内再通过
 * cleared 标记优先走浏览器通道，避免每次请求都先撞一次验证页。
 *
 * 第二步（可见弹窗）：若自动挑战在 9 秒内没通过（多半是源站下发了强制点选图片/滑块等交互式
 * 验证），把同一个 WebView 重新挂进一个全屏可见的弹窗（顶部有标题/提示/关闭按钮），加载验证页
 * 交给用户点一次；期间后台每 1.5 秒在同源页面里重试一次取数，用户点过验证后立刻拿到数据、
 * 自动关闭弹窗并把 Cookie 留给后续请求复用。
 */
object ShortFeedWebFetcher {

    private const val JS_BRIDGE = "hjShortFeedBridge"
    private const val AUTO_TIMEOUT_MS = 9_000L
    private const val VISIBLE_TIMEOUT_MS = 180_000L
    private const val VISIBLE_POLL_MS = 1_500L
    private const val XHR_TIMEOUT_MS = 8_000
    private const val RETRY_INTERVAL_MS = 1_300L
    private const val PAGE_WAIT_MS = 12_000L
    private const val CLEARED_TTL_MS = 15 * 60_000L

    /** 这些请求头不允许由页面脚本设置，或由浏览器自行管理，透传时跳过。 */
    private val skipHeaders = setOf(
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "content-length", "host",
        "accept-encoding", "body",
    )

    private val main = Handler(Looper.getMainLooper())
    private val fetchLock = ReentrantLock()
    private val pending = ConcurrentHashMap<String, Pending>()
    private val cleared = ConcurrentHashMap<String, Long>()

    @Volatile
    private var activityRef: WeakReference<Activity>? = null
    @Volatile
    private var appContext: Context? = null

    // 以下状态只在主线程读写（pageReady / readyLatch 由 pageLock 保护）
    private val pageLock = Any()
    private var webView: WebView? = null
    private var pageOrigin = ""
    private var pageReady = false
    private var readyLatch: CountDownLatch? = null
    private var overlayRoot: ViewGroup? = null
    private var overlayHint: TextView? = null
    @Volatile
    private var overlayCancelled = false

    private class Pending {
        val latch = CountDownLatch(1)
        @Volatile var status = 0
        @Volatile var contentType = ""
        @Volatile var body = ""
    }

    /** 由持有 Activity 的插件在启动时调用；只保存弱引用与应用上下文。 */
    fun attach(activity: Activity) {
        activityRef = WeakReference(activity)
        appContext = activity.applicationContext
    }

    /** 当前进程内该源站是否刚通过内置浏览器验证（可优先走浏览器通道）。 */
    fun isCleared(url: String): Boolean {
        val origin = originOf(url)
        if (origin.isEmpty()) return false
        val at = cleared[origin] ?: return false
        if (System.currentTimeMillis() - at > CLEARED_TTL_MS) {
            cleared.remove(origin)
            return false
        }
        return true
    }

    private fun originOf(url: String): String {
        return try {
            val uri = URI(url)
            val scheme = uri.scheme?.lowercase().orEmpty()
            if (scheme.isEmpty()) return ""
            val host = uri.host?.lowercase().orEmpty()
            if (host.isEmpty()) return ""
            val port = if (uri.port > 0) ":${uri.port}" else ""
            "$scheme://$host$port"
        } catch (_: Exception) {
            ""
        }
    }

    private fun runMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
            return
        }
        val latch = CountDownLatch(1)
        val posted = main.post {
            try {
                block()
            } finally {
                latch.countDown()
            }
        }
        if (!posted) return
        try {
            latch.await(6, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    /**
     * 在该 URL 所属源站上用内置浏览器完成验证并取回接口数据。
     * 成功返回与 ShortFeedProxyClient 一致的 JSON（ok/status/contentType/elapsedMs/body/...）；
     * 无法自动通过（网络失败、超时、需要人工交互）返回 null。
     */
    fun fetch(url: String, method: String, headers: JSONObject?): JSONObject? {
        // 调用方都在 IO 线程；万一在主线程调用直接放弃，避免阻塞 UI。
        if (Looper.myLooper() == Looper.getMainLooper()) return null
        val origin = originOf(url)
        if (origin.isEmpty()) return null
        if (!fetchLock.tryLock(4, TimeUnit.SECONDS)) return null
        try {
            val started = System.currentTimeMillis()
            val methodUpper = (method.ifBlank { "GET" }).uppercase()
            val bodyText = headers?.optString("body").orEmpty()
            val headerJson = buildHeaders(headers)

            // 第一步：先尝试隐藏 WebView 自动通过无需交互的托管挑战
            val autoDeadline = started + AUTO_TIMEOUT_MS
            if (ensurePage(origin, force = false, deadline = autoDeadline)) {
                fetchCore(
                    origin, url, methodUpper, headerJson, bodyText,
                    started, autoDeadline, visible = false,
                )?.let { return it }
            }

            // 第二步：自动没通过（多半是需要点选/滑块的交互式验证）→ 弹可见窗口请用户点一次
            return fetchVisible(origin, url, methodUpper, headerJson, bodyText, started)
        } finally {
            fetchLock.unlock()
        }
    }

    /** 在当前 WebView 里循环发起 XHR 取数；visible=true 时面向用户手动验证窗口（不强制重载页面）。 */
    private fun fetchCore(
        origin: String,
        url: String,
        method: String,
        headerJson: String,
        bodyText: String,
        started: Long,
        deadline: Long,
        visible: Boolean,
    ): JSONObject? {
        var attempts = 0
        var reloaded = false
        while (System.currentTimeMillis() < deadline) {
            if (visible && overlayCancelled) return null
            attempts++
            val p = Pending()
            val id = UUID.randomUUID().toString()
            val startedXhr = AtomicBoolean(false)
            runMain {
                val w = webView
                if (w != null) {
                    pending[id] = p
                    w.evaluateJavascript(xhrScript(id, url, method, headerJson, bodyText), null)
                    startedXhr.set(true)
                }
            }
            if (!startedXhr.get()) {
                pending.remove(id)
                return null
            }
            val wait = minOf(XHR_TIMEOUT_MS.toLong(), (deadline - System.currentTimeMillis()).coerceAtLeast(0L))
            val done = try {
                p.latch.await(wait, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                false
            }
            pending.remove(id)
            if (done) {
                val challenge = ShortFeedProxyClient.looksLikeChallenge(p.status, p.contentType, p.body)
                if (!challenge && p.status > 0 && p.body.isNotBlank()) {
                    cleared[origin] = System.currentTimeMillis()
                    if (visible) updateOverlayHint("验证已通过，正在加载内容…")
                    return JSONObject()
                        .put("ok", true)
                        .put("status", p.status)
                        .put("contentType", p.contentType)
                        .put("elapsedMs", (System.currentTimeMillis() - started).toInt())
                        .put("body", p.body)
                        .put("truncated", false)
                        .put("finalUrl", url)
                        .put("via", if (visible) "webview-popup" else "webview")
                }
            }
            if (visible) {
                // 可见窗口期间不重载页面，避免打断用户操作；隔一会儿再查一次是否已放行
                if (overlayCancelled) return null
                val remain = deadline - System.currentTimeMillis()
                if (remain <= 0) break
                try {
                    Thread.sleep(minOf(VISIBLE_POLL_MS, remain))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
                continue
            }
            // 仍在验证页/未放行：前几次先等页面挑战自行跑完；
            // 若多次尝试仍拿不到数据，强制重新打开一次源站首页触发新一轮验证。
            if (!reloaded && attempts >= 3) {
                reloaded = true
                if (System.currentTimeMillis() + 2_000L >= deadline) break
                if (!ensurePage(origin, force = true, deadline = deadline)) return null
                continue
            }
            if (System.currentTimeMillis() + RETRY_INTERVAL_MS >= deadline) break
            try {
                Thread.sleep(RETRY_INTERVAL_MS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
        }
        return null
    }

    /** 弹出可见验证窗口，等用户在窗口里点过一次验证后取回数据；关闭窗口或超时返回 null。 */
    private fun fetchVisible(
        origin: String,
        url: String,
        method: String,
        headerJson: String,
        bodyText: String,
        started: Long,
    ): JSONObject? {
        val act = activityRef?.get() ?: return null
        if (act.isFinishing || act.isDestroyed) return null
        if (!showOverlay(act, origin, url, method)) return null
        try {
            return fetchCore(
                origin, url, method, headerJson, bodyText,
                started, System.currentTimeMillis() + VISIBLE_TIMEOUT_MS, visible = true,
            )
        } finally {
            hideOverlay()
        }
    }

    private fun updateOverlayHint(text: String) {
        runMain {
            try {
                overlayHint?.text = text
            } catch (_: Exception) {
            }
        }
    }

    /** 确保内置浏览器已打开并加载了该源站首页；返回页面是否已就绪可用。 */
    private fun ensurePage(origin: String, force: Boolean, deadline: Long): Boolean {
        var needWait = false
        var ok = false
        var latch: CountDownLatch? = null
        runMain {
            val act = activityRef?.get()
            val ctx: Context? = act ?: appContext
            if (ctx == null) return@runMain
            var w = webView
            if (w == null) {
                w = createWebView(ctx)
                webView = w
                pageOrigin = ""
                synchronized(pageLock) { pageReady = false }
            }
            if (act != null) attachToWindow(act, w)
            if (!force && pageOrigin == origin && pageReady) {
                ok = true
                return@runMain
            }
            pageOrigin = origin
            val l = CountDownLatch(1)
            synchronized(pageLock) {
                pageReady = false
                readyLatch = l
            }
            latch = l
            w.loadUrl("$origin/")
            ok = true
            needWait = true
        }
        if (!ok) return false
        if (!needWait) return true
        val waitMs = minOf(PAGE_WAIT_MS, (deadline - System.currentTimeMillis()).coerceAtLeast(0L))
        return try {
            latch?.await(waitMs, TimeUnit.MILLISECONDS) ?: false
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(ctx: Context): WebView {
        val w = WebView(ctx)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadsImagesAutomatically = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mediaPlaybackRequiresUserGesture = true
        }
        w.setBackgroundColor(Color.TRANSPARENT)
        w.isVerticalScrollBarEnabled = false
        w.isHorizontalScrollBarEnabled = false
        w.applyHidden()
        try {
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(w, true)
        } catch (_: Exception) {
        }
        w.addJavascriptInterface(Bridge(), JS_BRIDGE)
        w.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                synchronized(pageLock) {
                    pageReady = true
                    readyLatch?.countDown()
                }
            }
        }
        return w
    }

    private fun WebView.applyHidden() {
        alpha = 0f
        isClickable = false
        isFocusable = false
        isFocusableInTouchMode = false
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        settings.loadsImagesAutomatically = false
        setBackgroundColor(Color.TRANSPARENT)
    }

    private fun WebView.applyInteractive() {
        alpha = 1f
        isClickable = true
        isFocusable = true
        isFocusableInTouchMode = true
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        visibility = View.VISIBLE
        settings.loadsImagesAutomatically = true
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        setBackgroundColor(Color.WHITE)
        requestFocus()
    }

    /** 把 1×1 透明 WebView 挂到当前窗口，保证页面正常加载与 JS 定时器不被节流。 */
    private fun attachToWindow(act: Activity, w: WebView) {
        if (w.parent != null) return
        try {
            val decor = act.window?.decorView as? ViewGroup ?: return
            val lp = FrameLayout.LayoutParams(1, 1)
            lp.gravity = Gravity.BOTTOM or Gravity.START
            w.applyHidden()
            decor.addView(w, lp)
        } catch (_: Exception) {
        }
    }

    /** 弹出可见的全屏验证弹窗：复用同一个 WebView 重新挂到弹窗里，并加载源站验证页。 */
    @SuppressLint("SetJavaScriptEnabled")
    private fun showOverlay(act: Activity, origin: String, url: String, method: String): Boolean {
        var ok = false
        runMain {
            val decor = act.window?.decorView as? ViewGroup ?: return@runMain
            val ctx: Context = act
            var w = webView
            if (w == null) {
                w = createWebView(ctx)
                webView = w
            }
            // 清掉旧弹窗（如有）
            val oldRoot = overlayRoot
            overlayRoot = null
            overlayHint = null
            if (oldRoot != null) {
                try {
                    (oldRoot.parent as? ViewGroup)?.removeView(oldRoot)
                } catch (_: Exception) {
                }
            }
            // 从隐藏位置取下，挂进可见弹窗
            try {
                (w.parent as? ViewGroup)?.removeView(w)
            } catch (_: Exception) {
            }
            overlayCancelled = false
            w.applyInteractive()
            val root = buildOverlay(ctx, w)
            overlayRoot = root
            try {
                decor.addView(root, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            } catch (_: Exception) {
                overlayRoot = null
                return@runMain
            }
            pageOrigin = origin
            synchronized(pageLock) {
                pageReady = false
                readyLatch = CountDownLatch(1)
            }
            // GET 请求直接把接口地址打开，让源站对同一路径下发验证页；其它方法打开源站首页
            val target = if (method == "GET" && url.length <= 600) url else "$origin/"
            w.loadUrl(target)
            ok = true
        }
        return ok
    }

    private fun buildOverlay(ctx: Context, w: WebView): ViewGroup {
        val dp = ctx.resources.displayMetrics.density
        fun d(v: Int) = (v * dp + 0.5f).toInt()
        val root = FrameLayout(ctx)
        root.setBackgroundColor(Color.WHITE)
        root.setFitsSystemWindows(true)
        val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        val header = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#16161A"))
            setPadding(d(14), d(10), d(10), d(10))
        }
        val texts = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        val title = TextView(ctx).apply {
            text = "源站人机验证"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setTypeface(null, Typeface.BOLD)
        }
        val hint = TextView(ctx).apply {
            text = "请在下方页面完成验证（勾选/点选/滑块），通过后会自动继续加载"
            setTextColor(Color.parseColor("#B5B5BD"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(0, d(2), 0, 0)
        }
        texts.addView(title)
        texts.addView(hint)
        val close = TextView(ctx).apply {
            text = "关闭"
            setTextColor(Color.parseColor("#FF7A8F"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(d(12), d(8), d(8), d(8))
            setOnClickListener { overlayCancelled = true }
        }
        header.addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(close, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        col.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        col.addView(w, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(col, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        overlayHint = hint
        return root
    }

    /** 关闭可见弹窗，把 WebView 还原为 1×1 隐藏态继续复用（Cookie 已由系统 CookieManager 保留）。 */
    private fun hideOverlay() {
        runMain {
            val root = overlayRoot
            overlayRoot = null
            overlayHint = null
            if (root != null) {
                try {
                    (root.parent as? ViewGroup)?.removeView(root)
                } catch (_: Exception) {
                }
            }
            val w = webView
            if (w != null) {
                try {
                    (w.parent as? ViewGroup)?.removeView(w)
                } catch (_: Exception) {
                }
                w.applyHidden()
                val act = activityRef?.get()
                if (act != null) attachToWindow(act, w)
            }
        }
    }

    private fun buildHeaders(headers: JSONObject?): String {
        val out = JSONObject()
        val keys = headers?.keys() ?: return out.toString()
        while (keys.hasNext()) {
            val k = keys.next()
            val v = headers.optString(k)
            if (k.lowercase() in skipHeaders || v.isBlank()) continue
            out.put(k, v)
        }
        return out.toString()
    }

    private fun xhrScript(id: String, url: String, method: String, headerJson: String, body: String): String {
        val idq = JSONObject.quote(id)
        val cb = "hjShortFeedBridge"
        val sb = StringBuilder(512)
        sb.append("(function(){try{")
        sb.append("var x=new XMLHttpRequest();")
        sb.append("x.open(").append(JSONObject.quote(method)).append(",").append(JSONObject.quote(url)).append(",true);")
        sb.append("x.withCredentials=true;")
        sb.append("x.timeout=").append(XHR_TIMEOUT_MS).append(";")
        sb.append("var h=").append(headerJson).append(";")
        sb.append("for(var k in h){try{x.setRequestHeader(k,h[k]);}catch(e){}}")
        sb.append("x.onload=function(){try{").append(cb).append(".onResult(").append(idq)
            .append(",String(x.status|0),(x.getResponseHeader('content-type')||''),(x.responseText||''));}")
            .append("catch(e){try{").append(cb).append(".onError(").append(idq).append(",String(e));}catch(_){}}};")
        sb.append("x.onerror=function(){try{").append(cb).append(".onError(").append(idq).append(",'network');}catch(_){}};")
        sb.append("x.ontimeout=function(){try{").append(cb).append(".onError(").append(idq).append(",'timeout');}catch(_){}};")
        if (body.isEmpty()) {
            sb.append("x.send();")
        } else {
            sb.append("x.send(").append(JSONObject.quote(body)).append(");")
        }
        sb.append("}catch(e){try{").append(cb).append(".onError(").append(idq).append(",String(e));}catch(_){}}})();")
        return sb.toString()
    }

    class Bridge {
        @JavascriptInterface
        fun onResult(id: String, status: String, contentType: String, body: String) {
            val p = pending.remove(id) ?: return
            p.status = status.toIntOrNull() ?: 0
            p.contentType = contentType
            p.body = body
            p.latch.countDown()
        }

        @JavascriptInterface
        fun onError(id: String, message: String) {
            val p = pending.remove(id) ?: return
            p.status = 0
            p.contentType = ""
            p.body = ""
            p.latch.countDown()
        }
    }
}
