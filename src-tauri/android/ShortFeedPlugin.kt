package com.hghub.player

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.Keep
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.hghub.player.shortfeed.ShortFeedConfigStore
import com.hghub.player.shortfeed.ShortFeedFavoritesStore
import com.hghub.player.shortfeed.ShortFeedProxyClient
import com.hghub.player.shortfeed.ShortFeedWebFetcher
import org.json.JSONObject
import java.io.File
import java.net.URL
import java.util.Collections
import java.util.concurrent.Executors

/**
 * 底部「短视频」栏目原生支撑：OkHttp 代理 + ConfigStore + ExoPlayer 覆盖层。
 * 覆盖层底部留出 TabBar 高度，保证底部菜单栏始终可见可点；事件经 trigger 回传前端。
 */
@TauriPlugin
@Keep
class ShortFeedPlugin(private val activity: Activity) : Plugin(activity) {

    init {
        // 供内置隐藏 WebView 自动过源站人机验证时挂载到当前窗口
        ShortFeedWebFetcher.attach(activity)
    }

    private val handler = Handler(Looper.getMainLooper())
    private val io = Executors.newCachedThreadPool()
    // 原生事件队列：通过普通 App 命令轮询取回，避免自定义插件事件的 ACL 限制。
    private val pendingEvents = Collections.synchronizedList(mutableListOf<String>())
    private var overlay: FrameLayout? = null
    private var playerView: PlayerView? = null
    private var coverView: ImageView? = null
    private var titleView: TextView? = null
    private var sourceView: TextView? = null
    private var progressView: SeekBar? = null
    private var hintView: TextView? = null
    private var hintRunnable: Runnable? = null
    private var seeking = false
    private var fastForward = false
    private var muteButton: Button? = null
    private var downloadButton: Button? = null
    private var favButton: Button? = null
    private var favModeButton: Button? = null
    private var fullscreenButton: Button? = null
    private var fullscreen = false
    private var player: ExoPlayer? = null
    private var muted = true
    private var liked = false
    private var favorited = false
    private var touchStartX = 0f
    private var touchStartY = 0f
    private var coverJob: Thread? = null
    private var coverUrl = ""
    private var progressRunnable: Runnable? = null
    // 原生自管解析后的视频列表：滑动/▲▼ 直接在原生切 ExoPlayer，不依赖事件回传链路。
    private var feedItems = org.json.JSONArray()
    private var feedIndex = 0
    private var feedBottomInset = 0
    private val feedLock = Any()
    private var feedBusy = false
    private var feedPageNo = 1
    private var feedSourceUrl = ""
    private var feedSourceName = ""
    private var feedPageMode = ""
    private var feedEndReached = false
    private var pendingEndAdvance = false
    private val playedKeys = mutableSetOf<String>()
    // 播放历史：下滑回到上一个播放过的视频，上滑继续随机抽未播视频。
    private val playHistory = mutableListOf<Int>()
    private var historyCursor = -1
    // online = 在线池随机刷；favorites = 本机已收藏栏目
    private var feedMode = "online"
    private fun favorites(): ShortFeedFavoritesStore = ShortFeedFavoritesStore(activity)

    @Command
    fun getLinks(invoke: Invoke) {
        try {
            invoke.resolve(JSObject(ShortFeedConfigStore(activity).getConfigJson()))
        } catch (e: Exception) {
            invoke.reject(e.message)
        }
    }

    @Command
    fun saveLinks(invoke: Invoke) {
        try {
            val config = invoke.getArgs().getString("config") ?: ""
            ShortFeedConfigStore(activity).saveConfigJson(config)
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message)
        }
    }

    @Command
    fun proxy(invoke: Invoke) {
        // Tauri Android 命令默认在主线程执行；OkHttp 同步请求必须切到 IO 线程池，
        // 否则会抛 android.os.NetworkOnMainThreadException。
        io.execute {
            try {
                val args = invoke.getArgs()
                val headers = args.optString("headers", "{}").let {
                    if (it.isBlank()) null else JSONObject(it)
                }
                val result = ShortFeedProxyClient.request(
                    args.getString("url") ?: "",
                    args.getString("method") ?: "GET",
                    headers
                )
                invoke.resolve(JSObject(result.toString()))
            } catch (e: Exception) {
                invoke.reject(e.message)
            }
        }
    }

    @Command
    fun takeEvents(invoke: Invoke) {
        val batch = synchronized(pendingEvents) {
            val copy = pendingEvents.toList()
            pendingEvents.clear()
            copy
        }
        val array = org.json.JSONArray()
        batch.forEach { array.put(it) }
        val result = JSObject()
        result.put("events", array)
        invoke.resolve(result)
    }

    private fun emit(event: String, payload: JSObject) {
        trigger(event, payload)
        // payload 必须是 JSON 对象而非字符串，否则前端 dispatch 会把参数读成 {}，
        // 导致 step(-1) 丢失 delta、progress/mute/like/fav 全部失效。
        val payloadJson = try {
            org.json.JSONObject(payload.toString())
        } catch (_: Exception) {
            org.json.JSONObject()
        }
        val item = org.json.JSONObject()
            .put("event", event)
            .put("payload", payloadJson)
        synchronized(pendingEvents) {
            if (pendingEvents.size > 200) pendingEvents.removeAt(0)
            pendingEvents.add(item.toString())
        }
    }

    /** 进入「短视频」栏时重新汇集多页视频池并随机起播。 */
    @Command
    fun refresh(invoke: Invoke) {
        val inset = invoke.getArgs().optInt("bottomInset", 0)
        activity.runOnUiThread { feedBottomInset = inset.coerceAtLeast(0) }
        io.execute {
            try {
                nativeRefresh()
                invoke.resolve()
            } catch (e: Exception) {
                invoke.reject(e.message)
            }
        }
    }

    /** 进入「已收藏」栏目：把本机收藏列表作为播放池，随机起播已收藏视频。 */
    @Command
    fun openFavorites(invoke: Invoke) {
        val args = invoke.getArgs()
        val inset = args.optInt("bottomInset", 0)
        val shuffle = args.optBoolean("shuffle", true)
        activity.runOnUiThread {
            try {
                feedBottomInset = inset.coerceAtLeast(0)
                enterFavoritesMode(shuffle)
                invoke.resolve()
            } catch (e: Exception) {
                invoke.reject(e.message)
            }
        }
    }

    @Command
    fun getFavorites(invoke: Invoke) {
        try {
            val result = JSObject()
            result.put("items", favorites().getJson())
            invoke.resolve(result)
        } catch (e: Exception) {
            invoke.reject(e.message)
        }
    }

    @Command
    fun setItems(invoke: Invoke) {
        val args = invoke.getArgs()
        activity.runOnUiThread {
            try {
                val next = org.json.JSONArray(args.getString("items") ?: "[]")
                // 前端整批替换列表时重置已播集合，避免把新列表误判为全部已播。
                if (next.length() != feedItems.length()) {
                    playedKeys.clear()
                }
                feedItems = next
                feedBottomInset = args.optInt("bottomInset", 0)
                feedIndex = args.optInt("index", 0)
                if (feedItems.length() > 0) playFeedIndex(feedIndex)
                else stopVideo()
                invoke.resolve()
            } catch (e: Exception) {
                invoke.reject(e.message)
            }
        }
    }

    /** 原生直接按索引播放池中的视频，并同步标题栏计数。 */
    private fun playFeedIndex(i: Int, recordHistory: Boolean = true) {
        val n = feedItems.length()
        if (n == 0 || i < 0 || i >= n) return
        feedIndex = i
        if (recordHistory) {
            // 从历史位置重新上滑随机抽新视频时，丢弃其后的旧历史分支。
            while (playHistory.size > historyCursor + 1) playHistory.removeAt(playHistory.size - 1)
            playHistory.add(i)
            historyCursor = playHistory.size - 1
        }
        val obj = feedItems.optJSONObject(i) ?: return
        val key = obj.optString("video", "")
        if (key.isNotBlank()) playedKeys.add(key)
        favorited = key.isNotBlank() && favorites().has(key)
        playVideo(
            key,
            obj.optString("title", ""),
            obj.optString("source", ""),
            obj.optString("cover", ""),
            feedBottomInset,
            i,
            n
        )
        updateCountLabel()
        val payload = JSObject()
        payload.put("index", i)
        payload.put("total", n)
        emit("index", payload)
        if (feedMode == "online") {
            // 未播余量不足时静默补池，保证连续随机切换始终有新视频。
            if (unplayedCount() <= 10) prefetchNextPage()
        }
    }

    @Command
    fun play(invoke: Invoke) {
        val args = invoke.getArgs()
        val url = args.getString("url") ?: ""
        val title = args.getString("title") ?: ""
        val source = args.getString("source") ?: ""
        val cover = args.getString("cover") ?: ""
        val bottomInset = args.optInt("bottomInset", 0)
        val index = args.optInt("index", 0)
        val total = args.optInt("total", 0)
        activity.runOnUiThread {
            try {
                playVideo(url, title, source, cover, bottomInset, index, total)
                invoke.resolve()
            } catch (e: Exception) {
                invoke.reject(e.message)
            }
        }
    }

    @Command
    fun stop(invoke: Invoke) {
        activity.runOnUiThread {
            stopVideo()
            invoke.resolve()
        }
    }

    @Command
    fun toggleMuteCommand(invoke: Invoke) {
        activity.runOnUiThread {
            val result = JSObject()
            result.put("muted", toggleMute())
            invoke.resolve(result)
        }
    }

    @Command
    fun setInteractions(invoke: Invoke) {
        val args = invoke.getArgs()
        val fav = args.optBoolean("favorited", false)
        activity.runOnUiThread {
            favButton?.setBackgroundColor(Color.parseColor(if (fav) "#FFF59E0B" else "#55000000"))
        }
        invoke.resolve()
    }

    @Command
    fun progress(invoke: Invoke) {
        val p = player
        val result = JSObject()
        result.put("current", p?.currentPosition ?: 0L)
        result.put("duration", p?.duration ?: 0L)
        result.put("playing", p?.isPlaying ?: false)
        invoke.resolve(result)
    }

    @Command
    fun exportConfig(invoke: Invoke) {
        try {
            val dir = activity.getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS) ?: activity.filesDir
            val file = File(dir, "links.json")
            file.writeText(ShortFeedConfigStore(activity).getConfigJson(), Charsets.UTF_8)
            Toast.makeText(activity, "已导出：${file.absolutePath}", Toast.LENGTH_LONG).show()
            val result = JSObject()
            result.put("path", file.absolutePath)
            invoke.resolve(result)
        } catch (e: Exception) {
            invoke.reject(e.message)
        }
    }

    private fun dp(value: Int): Int =
        (value * activity.resources.displayMetrics.density).toInt().coerceAtLeast(1)

    private fun roundButton(text: String): Button = Button(activity).apply {
        this.text = text
        textSize = 17f
        setTextColor(Color.WHITE)
        background = ColorDrawable(Color.parseColor("#77000000"))
        minWidth = 0
        minHeight = 0
        setPadding(0, 0, 0, 0)
    }

    @SuppressLint("InflateParams")
    private fun ensureOverlay(bottomInset: Int): FrameLayout {
        val content = activity.findViewById<ViewGroup>(android.R.id.content)
        val statusBar = activity.resources.getDimensionPixelSize(
            activity.resources.getIdentifier("status_bar_height", "dimen", "android")
        ).coerceAtLeast(0)
        val existing = overlay
        if (existing != null) {
            val lp = existing.layoutParams as FrameLayout.LayoutParams
            if (fullscreen) {
                lp.topMargin = 0
                lp.bottomMargin = 0
            } else {
                lp.topMargin = statusBar
                // bottomInset 由前端按设备像素比实测底部菜单栏高度传入；再留出 4dp 安全缝隙，
                // 保证覆盖层绝不压住底部菜单栏及其触摸区域。
                lp.bottomMargin = bottomInset.coerceAtLeast(0) + content.paddingBottom + dp(4)
            }
            existing.requestLayout()
            return existing
        }
        val view = PlayerView(activity).apply {
            useController = false
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            setBackgroundColor(Color.BLACK)
        }
        playerView = view
        val cover = ImageView(activity).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            visibility = View.GONE
        }
        coverView = cover
        val title = TextView(activity).apply {
            setTextColor(Color.WHITE)
            textSize = 15f
            maxLines = 2
            setShadowLayer(3f, 0f, 1f, Color.BLACK)
        }
        titleView = title
        val source = TextView(activity).apply {
            setTextColor(Color.parseColor("#C7C7D1"))
            textSize = 11f
            maxLines = 1
        }
        sourceView = source
        val progress = SeekBar(activity).apply {
            max = 1000
            splitTrack = false
            thumbOffset = 0
            setPadding(0, 0, 0, 0)
            progressTintList = ColorStateList.valueOf(Color.WHITE)
            thumbTintList = ColorStateList.valueOf(Color.WHITE)
            progressBackgroundTintList = ColorStateList.valueOf(Color.parseColor("#66FFFFFF"))
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar, p: Int, fromUser: Boolean) {
                    if (!fromUser) return
                    seeking = true
                    val d = player?.duration ?: 0L
                    if (d > 0) showHint("${formatTime(p * d / 1000L)} / ${formatTime(d)}")
                }
                override fun onStartTrackingTouch(sb: SeekBar) { seeking = true }
                override fun onStopTrackingTouch(sb: SeekBar) {
                    seeking = false
                    val d = player?.duration ?: 0L
                    if (d > 0) player?.seekTo(sb.progress * d / 1000L)
                }
            })
        }
        progressView = progress
        val hint = TextView(activity).apply {
            setTextColor(Color.WHITE)
            textSize = 15f
            setBackgroundColor(Color.parseColor("#BB000000"))
            setPadding(dp(18), dp(10), dp(18), dp(10))
            gravity = Gravity.CENTER
            visibility = View.GONE
        }
        hintView = hint
        val mute = roundButton("🔇")
        val download = roundButton("⬇")
        val fav = roundButton("★")
        val favMode = roundButton("收藏").apply { textSize = 11.5f }
        val fullscreenBtn = roundButton("全屏").apply { textSize = 11.5f }
        val close = roundButton("✕")
        muteButton = mute
        downloadButton = download
        favButton = fav
        favModeButton = favMode
        fullscreenButton = fullscreenBtn

        val topBar = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#66000000"))
            setPadding(dp(12), dp(10), dp(8), dp(10))
            addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(favMode, LinearLayout.LayoutParams(dp(54), dp(36)).apply { rightMargin = dp(6) })
            addView(fullscreenBtn, LinearLayout.LayoutParams(dp(54), dp(36)).apply { rightMargin = dp(6) })
            addView(mute, LinearLayout.LayoutParams(dp(42), dp(42)))
            addView(close, LinearLayout.LayoutParams(dp(42), dp(42)))
            elevation = dp(4).toFloat()
        }
        val prev = roundButton("▲").apply { textSize = 14f }
        val next = roundButton("▼").apply { textSize = 14f }
        val sideActions = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, 0, dp(12), 0)
            addView(download, LinearLayout.LayoutParams(dp(44), dp(44)))
            addView(fav, LinearLayout.LayoutParams(dp(44), dp(44)).apply { topMargin = dp(12) })
            addView(prev, LinearLayout.LayoutParams(dp(44), dp(44)).apply { topMargin = dp(12) })
            addView(next, LinearLayout.LayoutParams(dp(44), dp(44)).apply { topMargin = dp(12) })
            elevation = dp(4).toFloat()
        }
        val bottomInfo = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), 0, dp(76), dp(12))
            addView(source)
            addView(progress, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) })
        }
        val layer = ShortFeedTouchLayer(activity).apply {
            onSwipe = { delta -> emitStep(delta) }
            onTap = { x, _ -> handleTap(x) }
            addView(view, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            addView(cover, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            addView(topBar, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.TOP })
            addView(sideActions, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.RIGHT or Gravity.BOTTOM; bottomMargin = dp(40) })
            addView(bottomInfo, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.BOTTOM })
            addView(hint, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.CENTER })
            topBar.bringToFront()
            sideActions.bringToFront()
            bottomInfo.bringToFront()
            hint.bringToFront()
        }
        close.setOnClickListener { exitFullscreen(); stopVideo(); emit("stopped", JSObject()) }
        mute.setOnClickListener { toggleMute() }
        download.setOnClickListener { downloadCurrent() }
        fav.setOnClickListener { toggleFavorite() }
        favMode.setOnClickListener { toggleFavoritesMode() }
        fullscreenBtn.setOnClickListener { toggleFullscreen() }
        prev.setOnClickListener { emitStep(-1) }
        next.setOnClickListener { emitStep(1) }
        val lp = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
        ).apply {
            topMargin = statusBar
            bottomMargin = bottomInset.coerceAtLeast(0) + content.paddingBottom + dp(4)
        }
        content.addView(layer, lp)
        overlay = layer
        return layer
    }

    /** 自定义手势容器：显式拦截垂直滑动，避免子 PlayerView 消费触摸导致上滑无效。 */
    private inner class ShortFeedTouchLayer(context: android.content.Context) : FrameLayout(context) {
        var onSwipe: ((Int) -> Unit)? = null
        var onTap: ((Float, Float) -> Unit)? = null
        private var startX = 0f
        private var startY = 0f
        private var ownGesture = false
        private var intercepting = false

        override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> {
                    startX = ev.x
                    startY = ev.y
                    ownGesture = !isOnButton(this, ev.x, ev.y)
                    intercepting = false
                }
                MotionEvent.ACTION_MOVE -> {
                    if (ownGesture) {
                        val dy = startY - ev.y
                        val dx = kotlin.math.abs(startX - ev.x)
                        if (kotlin.math.abs(dy) > 14 && kotlin.math.abs(dy) > dx) intercepting = true
                    }
                }
            }
            return intercepting
        }

        override fun onTouchEvent(ev: MotionEvent): Boolean {
            if (!ownGesture && !intercepting) return false
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> return true
                MotionEvent.ACTION_MOVE -> return true
                MotionEvent.ACTION_UP -> {
                    val dy = startY - ev.y
                    val dx = kotlin.math.abs(startX - ev.x)
                    if (kotlin.math.abs(dy) > 36 && kotlin.math.abs(dy) > dx) {
                        onSwipe?.invoke(if (dy > 0) 1 else -1)
                    } else if (!intercepting && kotlin.math.abs(dx) < 36 && kotlin.math.abs(dy) < 36) {
                        onTap?.invoke(ev.x, ev.y)
                    }
                    intercepting = false
                    return true
                }
                MotionEvent.ACTION_CANCEL -> {
                    intercepting = false
                    return false
                }
                else -> return true
            }
        }
    }

    /** 点击中间暂停/播放，点击右侧 2 倍速快进；按钮与进度条区域不触发。 */
    private fun handleTap(x: Float) {
        val p = player ?: return
        val w = overlay?.width?.takeIf { it > 0 } ?: return
        if (x >= w * 0.68f) {
            fastForward = !fastForward
            p.playbackParameters = PlaybackParameters(if (fastForward) 2f else 1f, 1f)
            showHint(if (fastForward) "2 倍速快进" else "恢复 1 倍速")
            val payload = JSObject()
            payload.put("speed", if (fastForward) 2 else 1)
            emit("speed", payload)
        } else {
            val play = !p.playWhenReady
            p.playWhenReady = play
            showHint(if (play) "▶ 播放" else "⏸ 暂停")
            val payload = JSObject()
            payload.put("playing", play)
            emit("playstate", payload)
        }
    }

    private fun formatTime(ms: Long): String {
        val sec = (ms / 1000L).coerceAtLeast(0L)
        return "%02d:%02d".format(sec / 60L, sec % 60L)
    }

    private fun showHint(msg: String) {
        activity.runOnUiThread {
            val v = hintView ?: return@runOnUiThread
            v.text = msg
            v.visibility = View.VISIBLE
            v.bringToFront()
            hintRunnable?.let { handler.removeCallbacks(it) }
            val task = Runnable { v.visibility = View.GONE }
            hintRunnable = task
            handler.postDelayed(task, 750)
        }
    }

    private fun isOnButton(parent: View, x: Float, y: Float): Boolean {
        val loc = IntArray(2)
        parent.getLocationOnScreen(loc)
        val sx = loc[0] + x
        val sy = loc[1] + y
        fun walk(v: View): Boolean {
            if ((v is Button || v is SeekBar) && v.isShown) {
                val l = IntArray(2)
                v.getLocationOnScreen(l)
                // 进度条加 8dp 触摸容差，避免拖动进度条时误触暂停/快进。
                val pad = if (v is SeekBar) dp(8) else 0
                if (sx >= l[0] - pad && sx <= l[0] + v.width + pad &&
                    sy >= l[1] - pad && sy <= l[1] + v.height + pad) return true
            }
            if (v is ViewGroup) {
                for (i in 0 until v.childCount) if (walk(v.getChildAt(i))) return true
            }
            return false
        }
        return walk(parent)
    }

    // ---- 原生自管「换一批 / 下一页」：点击即在 IO 线程拉取、解析、起播，不依赖 JS 事件回传 ----
    private val defaultVideoPaths = listOf(
        "definitionURL", "definitionurl", "definitionUrl", "url", "video_url", "videoUrl",
        "download_url", "downloadUrl", "preview_mp4", "play_url", "playUrl", "video", "src",
        "stream_url", "m3u8", "hls_url"
    )
    private val defaultCoverPaths = listOf("cover", "coverUrl", "cover_small", "image", "imageUrl", "thumbnail", "pic")
    private val defaultTitlePaths = listOf("title", "name", "jp_title", "desc", "caption")
    private val imageSuffix = Regex("\\.(jpg|jpeg|png|gif|webp)(\\?|#|$)", RegexOption.IGNORE_CASE)

    private fun activeSource(): JSONObject? {
        val cfg = try { JSONObject(ShortFeedConfigStore(activity).getConfigJson()) } catch (_: Exception) { return null }
        val sources = cfg.optJSONArray("sources") ?: return null
        val activeId = cfg.optString("activeSourceId", "")
        var fallback: JSONObject? = null
        for (i in 0 until sources.length()) {
            val s = sources.optJSONObject(i) ?: continue
            if (s.optString("id", "") == activeId) return s
            if (fallback == null && s.optBoolean("enabled", false)) fallback = s
        }
        return fallback
    }

    private fun isMediaUrl(v: String): Boolean {
        val t = v.trim()
        return (t.startsWith("http://", true) || t.startsWith("https://", true)) && !imageSuffix.containsMatchIn(t)
    }

    private fun firstField(obj: JSONObject, paths: List<String>, mediaOnly: Boolean = true): String? {
        for (p in paths) {
            val v = obj.opt(p)
            if (v !is String || v.isBlank() || v == "null") continue
            val t = v.trim()
            if (!mediaOnly || isMediaUrl(t)) return t
        }
        return null
    }

    private fun paths(maps: JSONObject?, key: String, defaults: List<String>): List<String> {
        val arr = maps?.optJSONArray(key) ?: return defaults
        val custom = (0 until arr.length()).mapNotNull { arr.optString(it).takeIf { s -> s.isNotBlank() && s != "null" } }
        return if (custom.isNotEmpty()) custom + defaults else defaults
    }

    private fun findList(root: Any, listPath: String): org.json.JSONArray? {
        if (root is org.json.JSONArray) return root
        if (root !is JSONObject) return null
        fun byPath(obj: JSONObject, path: String): org.json.JSONArray? {
            if (path.isBlank()) return null
            var cur: Any? = obj
            for (seg in path.split('.')) {
                cur = (cur as? JSONObject)?.opt(seg) ?: return null
            }
            return cur as? org.json.JSONArray
        }
        byPath(root, listPath)?.let { return it }
        for (p in listOf("data", "items", "list", "videos", "results", "rows", "records", "content",
            "data.list", "data.items", "data.videos", "data.rows", "data.results")) {
            byPath(root, p)?.let { return it }
        }
        fun deep(v: Any, depth: Int): org.json.JSONArray? {
            if (depth > 5) return null
            when (v) {
                is org.json.JSONArray -> {
                    for (i in 0 until v.length()) {
                        val row = v.opt(i)
                        if (row is String && isMediaUrl(row)) return v
                        if (row is JSONObject && firstField(row, defaultVideoPaths) != null) return v
                    }
                    return null
                }
                is JSONObject -> {
                    val keys = v.keys()
                    while (keys.hasNext()) {
                        val child = v.opt(keys.next()) ?: continue
                        deep(child, depth + 1)?.let { return it }
                    }
                    return null
                }
                else -> return null
            }
        }
        return deep(root, 0)
    }

    private fun parseFeedItems(body: String, maps: JSONObject?): org.json.JSONArray {
        val out = org.json.JSONArray()
        val root: Any = try {
            val t = body.trim()
            if (t.startsWith("[")) org.json.JSONArray(t) else JSONObject(t)
        } catch (_: Exception) { return out }
        val list = findList(root, maps?.optString("listPath") ?: "") ?: return out
        val vPaths = paths(maps, "videoPaths", defaultVideoPaths)
        val cPaths = paths(maps, "coverPaths", defaultCoverPaths)
        val tPaths = paths(maps, "titlePaths", defaultTitlePaths)
        val source = feedSourceName.ifBlank { "当前链接" }
        for (i in 0 until list.length()) {
            val row = list.opt(i)
            val obj = row as? JSONObject ?: JSONObject()
            val video = firstField(obj, vPaths) ?: (row as? String)?.takeIf { isMediaUrl(it) }?.trim()
            if (video == null) continue
            val cover = firstField(obj, cPaths, false) ?: ""
            val title = (obj.optString("title").takeIf { it.isNotBlank() }
                ?: obj.optString("name").takeIf { it.isNotBlank() }
                ?: obj.optString("desc").takeIf { it.isNotBlank() }
                ?: "视频 ${i + 1}")
            out.put(JSONObject().put("video", video).put("cover", cover).put("title", title).put("source", source))
        }
        return out
    }

    private fun addQuery(url: String, key: String, value: String): String {
        val re = Regex("([?&])$key=[^&]*")
        return if (re.containsMatchIn(url)) re.replace(url) { m -> m.groupValues[1] + key + "=" + value }
        else url + (if (url.contains("?")) "&" else "?") + "$key=$value"
    }

    private fun resolvePageTemplate(url: String, page: Int): String =
        url.replace(Regex("\\{\\{?page\\}?\\}", RegexOption.IGNORE_CASE), page.toString())

    private fun pageCandidate(url: String, page: Int, mode: String, pageSize: Int): String {
        if (url.isBlank()) return ""
        val n = page.coerceAtLeast(2)
        return try {
            when (mode) {
                "path:page" -> {
                    val u = java.net.URL(url)
                    val path = u.path.trimEnd('/') + "/page-$n"
                    val q = u.query
                    "${u.protocol}://${u.authority}$path" + (if (q.isNullOrBlank()) "" else "?$q")
                }
                "query:p" -> addQuery(url, "p", n.toString())
                "query:offset" -> addQuery(url, "offset", ((n - 1) * pageSize.coerceAtLeast(1)).toString())
                else -> addQuery(url, "page", n.toString())
            }
        } catch (_: Exception) { "" }
    }

    private fun showNativeHint(msg: String) {
        activity.runOnUiThread { sourceView?.text = "$msg · v28" }
    }

    private fun syncItemsToJs(items: org.json.JSONArray) {
        try {
            val payload = JSObject()
            payload.put("items", items.toString())
            emit("nativeitems", payload)
        } catch (_: Exception) { /* 前端不同步不影响原生播放 */ }
    }

    private fun updateCountLabel() {
        val n = feedItems.length()
        if (feedMode == "favorites") {
            sourceView?.text = if (n > 0) "已收藏 $n 条 · 第 ${feedIndex + 1} 条 · v28" else "已收藏 0 条 · v28"
            return
        }
        val name = feedSourceName.ifBlank { "当前链接" }
        sourceView?.text = if (n > 0) "已播 ${playedKeys.size} / $n 条 · $name · v28" else "$name · v28"
    }

    private fun unplayedCount(): Int {
        val n = feedItems.length()
        var c = 0
        for (i in 0 until n) {
            val k = feedItems.optJSONObject(i)?.optString("video", "") ?: ""
            if (k.isNotBlank() && !playedKeys.contains(k)) c++
        }
        return c
    }

    private fun pickRandomUnplayed(): Int {
        val n = feedItems.length()
        if (n == 0) return -1
        val candidates = mutableListOf<Int>()
        for (i in 0 until n) {
            val k = feedItems.optJSONObject(i)?.optString("video", "") ?: ""
            if (k.isNotBlank() && !playedKeys.contains(k)) candidates.add(i)
        }
        return candidates.randomOrNull() ?: -1
    }

    private fun pickRandomAny(): Int {
        val n = feedItems.length()
        if (n == 0) return -1
        return (0 until n).random()
    }

    private fun startLoading(): Boolean = synchronized(feedLock) {
        if (feedBusy) false else { feedBusy = true; true }
    }

    private fun finishLoading() { synchronized(feedLock) { feedBusy = false } }

    /** 打开栏目时先拉首屏随机起播，再在后台静默把其它页/其它批次并入视频池。 */
    private fun nativeRefresh() {
        if (!startLoading()) return
        val src = activeSource()
        if (src == null) {
            finishLoading()
            showNativeHint("没有启用的链接，请到「我的」设置")
            return
        }
        feedMode = "online"
        activity.runOnUiThread { favModeButton?.text = "收藏" }
        feedSourceName = src.optString("name", "当前链接")
        feedSourceUrl = src.optString("url", "")
        feedPageNo = 1
        feedPageMode = ""
        feedEndReached = false
        val baseUrl = feedSourceUrl
        val headers = src.optJSONObject("headers")
        val method = src.optString("method", "GET")
        val maps = src.optJSONObject("maps")
        val firstUrl = resolvePageTemplate(baseUrl, 1)
        val initial = try {
            val resp = ShortFeedProxyClient.request(firstUrl, method, headers)
            if (resp.optBoolean("ok", false)) parseFeedItems(resp.optString("body", ""), maps)
            else org.json.JSONArray()
        } catch (_: Exception) { org.json.JSONArray() }
        if (initial.length() == 0) {
            finishLoading()
            showNativeHint("未解析出视频，请检查后台链接")
            return
        }
        synchronized(feedLock) {
            feedItems = initial
            playedKeys.clear()
            playHistory.clear()
            historyCursor = -1
        }
        syncItemsToJs(initial)
        finishLoading()
        activity.runOnUiThread { playFeedIndex(pickRandomUnplayed()) }
        // 后台扩池：第 2~5 页 + 多组随机时间戳变体，跨页/跨批次汇成一个视频池。
        val extra = mutableListOf<String>()
        for (p in 2..5) {
            if (baseUrl.contains("{page}")) extra.add(resolvePageTemplate(baseUrl, p))
            else extra.add(pageCandidate(baseUrl, p, "query:page", initial.length()))
        }
        val ts = System.currentTimeMillis()
        for (k in 0..3) extra.add(addQuery(firstUrl, "_ts", (ts + k * 7919L + (0..999).random()).toString()))
        io.execute { fetchAndAppend(extra, src, autoPlay = false, collectAll = true) { _, _ -> } }
    }

    /** 进入「已收藏」栏目：用本机收藏列表替换视频池，随机起播。 */
    private fun enterFavoritesMode(shuffle: Boolean) {
        val arr = favorites().getAll()
        if (arr.length() == 0) {
            feedMode = "favorites"
            feedItems = org.json.JSONArray()
            playedKeys.clear()
            playHistory.clear()
            historyCursor = -1
            activity.runOnUiThread {
                favModeButton?.text = "全部"
                stopVideo()
                val layer = ensureOverlay(feedBottomInset)
                layer.visibility = View.VISIBLE
                sourceView?.text = "还没有收藏视频，点 ★ 收藏后再来 · v28"
                val payload = JSObject()
                payload.put("mode", "favorites")
                payload.put("count", 0)
                emit("mode", payload)
            }
            return
        }
        feedMode = "favorites"
        feedItems = arr
        playedKeys.clear()
        playHistory.clear()
        historyCursor = -1
        feedSourceName = "已收藏"
        syncItemsToJs(arr)
        val start = if (shuffle) (0 until arr.length()).random() else 0
        activity.runOnUiThread {
            favModeButton?.text = "全部"
            playFeedIndex(start)
            val payload = JSObject()
            payload.put("mode", "favorites")
            payload.put("count", arr.length())
            emit("mode", payload)
        }
    }

    /** 顶部「收藏 / 全部」按钮：在已收藏栏目与在线随机池之间切换。 */
    private fun toggleFavoritesMode() {
        if (feedMode == "favorites") {
            feedMode = "online"
            activity.runOnUiThread { favModeButton?.text = "收藏" }
            io.execute {
                try {
                    nativeRefresh()
                } catch (_: Exception) {
                    showNativeHint("返回在线视频失败")
                }
            }
        } else {
            activity.runOnUiThread {
                enterFavoritesMode(shuffle = false)
                if (feedItems.length() == 0) showHint("还没有收藏视频，先点 ★ 收藏")
            }
        }
    }

    /** ★ 收藏 / 取消收藏当前视频：持久化到本机，并同步按钮颜色与提示。 */
    private fun toggleFavorite() {
        val obj = feedItems.optJSONObject(feedIndex) ?: return
        val on = favorites().toggle(obj)
        favorited = on
        activity.runOnUiThread {
            favButton?.setBackgroundColor(Color.parseColor(if (on) "#FFF59E0B" else "#55000000"))
            showHint(if (on) "已收藏，可在顶部「收藏」查看" else "已取消收藏")
            val payload = JSObject()
            payload.put("favorited", on)
            payload.put("count", favorites().count())
            emit("fav", payload)
        }
        if (feedMode == "favorites" && !on) {
            // 在已收藏栏目里取消收藏：立即从当前池移除该视频并切到下一条。
            val newArr = favorites().getAll()
            feedItems = newArr
            playedKeys.clear()
            playHistory.clear()
            historyCursor = -1
            syncItemsToJs(newArr)
            if (newArr.length() == 0) {
                feedIndex = 0
                activity.runOnUiThread {
                    stopVideo()
                    sourceView?.text = "已收藏 0 条 · v28"
                }
            } else {
                val next = feedIndex.coerceIn(0, newArr.length() - 1)
                feedIndex = next
                activity.runOnUiThread { playFeedIndex(next) }
            }
        }
    }

    /** 下载当前视频到系统「下载」目录（MediaStore/DownloadManager 可见）。 */
    private fun downloadCurrent() {
        val obj = feedItems.optJSONObject(feedIndex)
        val url = obj?.optString("video", "") ?: ""
        if (url.isBlank()) {
            showNativeHint("当前视频地址为空，无法下载")
            return
        }
        val rawTitle = obj?.optString("title", "").orEmpty().ifBlank { "shortvideo_${System.currentTimeMillis()}" }
        val safe = rawTitle.replace(Regex("[\\\\/:*?\"<>|\\r\\n\\t]"), "_").take(60).trim().ifBlank { "shortvideo" }
        val name = "$safe.mp4"
        try {
            val dm = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(Uri.parse(url))
                .setTitle(rawTitle)
                .setDescription("短视频下载")
                .setMimeType("video/mp4")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                .setAllowedOverMetered(true)
                .setAllowedOverRoaming(true)
            val src = activeSource()
            val headers = src?.optJSONObject("headers")
            if (headers != null) {
                val keys = headers.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    val v = headers.optString(k, "")
                    if (v.isNotBlank()) req.addRequestHeader(k, v)
                }
            }
            dm.enqueue(req)
            showHint("已开始下载：$name")
            val payload = JSObject()
            payload.put("name", name)
            emit("download", payload)
        } catch (e: Exception) {
            showHint("下载失败：${e.message ?: "未知错误"}")
        }
    }

    /** 全屏：隐藏系统栏与底部信息，视频铺满整屏；再点退出恢复避让。 */
    private fun toggleFullscreen() {
        if (fullscreen) exitFullscreen() else enterFullscreen()
    }

    private fun enterFullscreen() {
        if (fullscreen) return
        fullscreen = true
        val layer = overlay ?: return
        val lp = layer.layoutParams as FrameLayout.LayoutParams
        lp.topMargin = 0
        lp.bottomMargin = 0
        layer.requestLayout()
        playerView?.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_ZOOM
        activity.runOnUiThread {
            fullscreenButton?.text = "退出全屏"
            val ctrl = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            ctrl.hide(WindowInsetsCompat.Type.systemBars())
            ctrl.systemBarsBehavior = androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        val payload = JSObject()
        payload.put("fullscreen", true)
        emit("fullscreen", payload)
    }

    private fun exitFullscreen() {
        if (!fullscreen) return
        fullscreen = false
        val layer = overlay ?: return
        val content = activity.findViewById<ViewGroup>(android.R.id.content)
        val statusBar = activity.resources.getDimensionPixelSize(
            activity.resources.getIdentifier("status_bar_height", "dimen", "android")
        ).coerceAtLeast(0)
        val lp = layer.layoutParams as FrameLayout.LayoutParams
        lp.topMargin = statusBar
        lp.bottomMargin = feedBottomInset.coerceAtLeast(0) + content.paddingBottom + dp(4)
        layer.requestLayout()
        playerView?.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
        activity.runOnUiThread {
            fullscreenButton?.text = "全屏"
            val ctrl = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            ctrl.show(WindowInsetsCompat.Type.systemBars())
        }
        val payload = JSObject()
        payload.put("fullscreen", false)
        emit("fullscreen", payload)
    }

    /** 按候选地址依次拉取并把去重后的新视频追加到视频池；silent 预加载不打断当前播放。 */
    private fun fetchAndAppend(
        urls: List<String>,
        src: JSONObject,
        autoPlay: Boolean,
        collectAll: Boolean = false,
        onSuccess: (String, Int) -> Unit
    ): Boolean {
        val headers = src.optJSONObject("headers")
        val method = src.optString("method", "GET")
        val maps = src.optJSONObject("maps")
        val oldLen = feedItems.length()
        val seen = mutableSetOf<String>()
        for (i in 0 until oldLen) seen.add(feedItems.optJSONObject(i)?.optString("video", "") ?: "")
        var added: org.json.JSONArray? = null
        var usedUrl = ""
        try {
            for (url in urls.filter { it.isNotBlank() }.distinct()) {
                val resp = ShortFeedProxyClient.request(url, method, headers)
                if (!resp.optBoolean("ok", false)) continue
                val parsed = parseFeedItems(resp.optString("body", ""), maps)
                val fresh = org.json.JSONArray()
                for (i in 0 until parsed.length()) {
                    val it = parsed.optJSONObject(i) ?: continue
                    val key = it.optString("video", "")
                    if (key.isBlank() || seen.contains(key)) continue
                    seen.add(key)
                    fresh.put(it)
                }
                if (fresh.length() > 0) {
                    if (added == null) added = org.json.JSONArray()
                    for (j in 0 until fresh.length()) added.put(fresh.optJSONObject(j))
                    usedUrl = url
                    if (!collectAll) break
                }
            }
        } catch (_: Exception) { return false }
        val fresh = added ?: return false
        val merged = org.json.JSONArray()
        for (i in 0 until oldLen) merged.put(feedItems.optJSONObject(i))
        for (i in 0 until fresh.length()) merged.put(fresh.optJSONObject(i))
        onSuccess(usedUrl, oldLen)
        activity.runOnUiThread {
            feedItems = merged
            if (autoPlay || pendingEndAdvance) {
                pendingEndAdvance = false
                val freshCount = merged.length() - oldLen
                val pick = if (freshCount > 0) oldLen + (0 until freshCount).random() else pickRandomUnplayed()
                playFeedIndex(if (pick >= 0) pick else oldLen)
            } else {
                updateCountLabel()
                val payload = JSObject()
                payload.put("index", feedIndex)
                payload.put("total", merged.length())
                emit("index", payload)
            }
        }
        syncItemsToJs(merged)
        return true
    }

    /**
     * 滑动自动续流：优先探测下一页；若接口不分页，则重拉当前链接并去重追加
     * （附随机时间戳绕过缓存），让用户在滑动中自然看到其它页 / 其它批次的视频。
     */
    private fun ensureMore(silent: Boolean, autoPlay: Boolean) {
        if (feedMode != "online") return
        if (!startLoading()) {
            if (autoPlay) synchronized(feedLock) { pendingEndAdvance = true }
            return
        }
        val src = activeSource()
        if (src == null) {
            finishLoading()
            if (!silent) showNativeHint("没有启用的链接，请到「我的」设置")
            return
        }
        feedSourceName = src.optString("name", "当前链接")
        feedSourceUrl = src.optString("url", "")
        val baseUrl = feedSourceUrl
        val nextPage = feedPageNo + 1
        val modes = if (feedPageMode.isNotBlank()) listOf(feedPageMode)
            else listOf("query:page", "path:page", "query:p", "query:offset")
        val pageUrls = mutableListOf<String>()
        if (!feedEndReached) {
            for (p in nextPage..(nextPage + 1)) {
                if (baseUrl.contains("{page}")) pageUrls.add(resolvePageTemplate(baseUrl, p))
                for (m in modes) pageUrls.add(pageCandidate(baseUrl, p, m, feedItems.length()))
            }
        }
        val batchUrl = resolvePageTemplate(baseUrl, 1)
        val ts = System.currentTimeMillis()
        val batchUrls = listOf(
            addQuery(batchUrl, "_ts", ts.toString()),
            addQuery(batchUrl, "_r", "${ts}${(100..999).random()}"),
            addQuery(batchUrl, "_ts", (ts + 7919).toString())
        )
        if (!silent) activity.runOnUiThread { sourceView?.text = "正在加载更多视频… · v28" }
        io.execute {
            try {
                var ok = false
                if (pageUrls.isNotEmpty()) {
                    ok = fetchAndAppend(pageUrls, src, autoPlay, onSuccess = { used, oldLen ->
                        val matchedPage = if (used.isBlank()) nextPage else {
                            var found = nextPage
                            for (p in nextPage..(nextPage + 1)) {
                                if (modes.any { pageCandidate(baseUrl, p, it, oldLen) == used }) { found = p; break }
                            }
                            found
                        }
                        feedPageNo = matchedPage
                        feedPageMode = modes.firstOrNull { pageCandidate(baseUrl, matchedPage, it, oldLen) == used } ?: ""
                        feedEndReached = false
                    })
                }
                if (!ok) {
                    ok = fetchAndAppend(batchUrls, src, autoPlay, onSuccess = { _, _ ->
                        // 接口无分页字段时靠换批持续扩池；若本页能翻则继续尝试下一页。
                        if (pageUrls.isEmpty()) feedEndReached = true
                    })
                }
                if (!ok) {
                    synchronized(feedLock) { pendingEndAdvance = false }
                    if (!silent) showNativeHint("暂无更多视频，稍后再滑可重试")
                }
            } finally { finishLoading() }
        }
    }

    private fun prefetchNextPage() = ensureMore(silent = true, autoPlay = false)

    private fun emitStep(delta: Int) {
        val n = feedItems.length()
        if (n > 0) {
            // 下滑 / ▲：沿播放历史回退到上一个真正播放过的视频。
            if (delta < 0) {
                if (historyCursor > 0) {
                    historyCursor--
                    val back = playHistory[historyCursor]
                    activity.runOnUiThread { playFeedIndex(back, recordHistory = false) }
                } else {
                    showNativeHint("已经是上一个播放过的视频")
                }
                return
            }
            // 上滑 / ▼：若历史后方还有已播视频则前进，否则从跨页池随机抽未播视频。
            if (historyCursor >= 0 && historyCursor < playHistory.size - 1) {
                historyCursor++
                val forward = playHistory[historyCursor]
                activity.runOnUiThread { playFeedIndex(forward, recordHistory = false) }
                return
            }
            if (feedMode == "favorites") {
                var pick = pickRandomUnplayed()
                if (pick < 0) {
                    playedKeys.clear()
                    pick = pickRandomAny()
                }
                if (pick >= 0) activity.runOnUiThread { playFeedIndex(pick) }
                return
            }
            if (unplayedCount() <= 10) ensureMore(silent = true, autoPlay = false)
            val pick = pickRandomUnplayed()
            if (pick >= 0) {
                activity.runOnUiThread { playFeedIndex(pick) }
            } else {
                ensureMore(silent = false, autoPlay = true)
            }
            return
        }
        val payload = JSObject()
        payload.put("delta", delta)
        emit("step", payload)
    }

    private fun ensurePlayer() {
        if (player != null) return
        player = ExoPlayer.Builder(activity).build().apply {
            repeatMode = Player.REPEAT_MODE_ONE
            volume = if (muted) 0f else 1f
            addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (playbackState == Player.STATE_READY) {
                        coverView?.visibility = View.GONE
                        emit("ready", JSObject())
                    }
                }
                override fun onPlayerError(error: PlaybackException) {
                    val payload = JSObject()
                    payload.put("message", error.message ?: "视频播放失败")
                    stopVideo()
                    emit("error", payload)
                }
            })
        }
        playerView?.player = player
    }

    private fun loadCover(url: String) {
        coverJob?.interrupt()
        coverJob = null
        coverUrl = url
        if (url.isBlank()) {
            coverView?.visibility = View.GONE
            coverView?.setImageDrawable(null)
            return
        }
        coverView?.visibility = View.VISIBLE
        coverView?.setImageDrawable(null)
        val job = Thread {
            val current = Thread.currentThread()
            try {
                val conn = URL(url).openConnection()
                conn.connectTimeout = 5000
                conn.readTimeout = 5000
                val bmp = BitmapFactory.decodeStream(conn.getInputStream())
                activity.runOnUiThread {
                    if (!current.isInterrupted && url == coverUrl && bmp != null) coverView?.setImageBitmap(bmp)
                }
            } catch (_: Exception) {
                activity.runOnUiThread {
                    if (!current.isInterrupted && url == coverUrl) coverView?.visibility = View.GONE
                }
            }
        }
        coverJob = job
        job.start()
    }

    private fun playVideo(url: String, title: String, source: String, cover: String, bottomInset: Int, index: Int = 0, total: Int = 0) {
        if (url.isBlank()) {
            stopVideo()
            return
        }
        val layer = ensureOverlay(bottomInset)
        layer.visibility = View.VISIBLE
        titleView?.text = title
        sourceView?.text = (if (total > 0) "第 ${index + 1} / $total 条 · $source" else source) + " · v28"
        favButton?.setBackgroundColor(Color.parseColor(if (favorited) "#FFF59E0B" else "#55000000"))
        muteButton?.text = if (muted) "🔇" else "🔊"
        // 播放期间保持屏幕常亮，禁止自动息屏/黑屏。
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        layer.keepScreenOn = true
        playerView?.keepScreenOn = true
        loadCover(cover)
        ensurePlayer()
        player?.stop()
        player?.clearMediaItems()
        seeking = false
        fastForward = false
        player?.playbackParameters = PlaybackParameters(1f, 1f)
        player?.volume = if (muted) 0f else 1f
        player?.setMediaItem(MediaItem.fromUri(url))
        player?.prepare()
        player?.playWhenReady = true
        startProgressTicker()
    }

    private fun startProgressTicker() {
        progressRunnable?.let { handler.removeCallbacks(it) }
        val task = object : Runnable {
            override fun run() {
                val p = player
                if (p != null && overlay?.visibility == View.VISIBLE && p.duration > 0) {
                    if (!seeking) progressView?.progress = (p.currentPosition * 1000 / p.duration).toInt().coerceIn(0, 1000)
                    val payload = JSObject()
                    payload.put("current", p.currentPosition)
                    payload.put("duration", p.duration)
                    emit("progress", payload)
                }
                handler.postDelayed(this, 250)
            }
        }
        progressRunnable = task
        handler.postDelayed(task, 250)
    }

    private fun stopVideo() {
        if (fullscreen) exitFullscreen()
        player?.stop()
        player?.clearMediaItems()
        coverJob?.interrupt()
        coverJob = null
        coverView?.visibility = View.GONE
        overlay?.visibility = View.GONE
        progressRunnable?.let { handler.removeCallbacks(it) }
        progressRunnable = null
        seeking = false
        fastForward = false
        progressView?.progress = 0
        hintRunnable?.let { handler.removeCallbacks(it) }
        hintView?.visibility = View.GONE
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun toggleMute(): Boolean {
        muted = !muted
        player?.volume = if (muted) 0f else 1f
        muteButton?.text = if (muted) "🔇" else "🔊"
        val payload = JSObject()
        payload.put("muted", muted)
        emit("mute", payload)
        return muted
    }

    override fun onPause(activity: AppCompatActivity) {
        player?.pause()
    }

    override fun onStop(activity: AppCompatActivity) {
        player?.stop()
        player?.clearMediaItems()
        overlay?.visibility = View.GONE
        progressRunnable?.let { handler.removeCallbacks(it) }
        progressRunnable = null
    }

    override fun onDestroy(activity: AppCompatActivity) {
        handler.removeCallbacksAndMessages(null)
        io.shutdownNow()
        coverJob?.interrupt()
        player?.release()
        player = null
        activity.findViewById<ViewGroup>(android.R.id.content)?.removeView(overlay)
        overlay = null
    }
}
