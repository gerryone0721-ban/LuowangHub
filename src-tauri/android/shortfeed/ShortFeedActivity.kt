package com.hghub.player.shortfeed

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import org.json.JSONObject
import java.io.File
import java.net.URL

/**
 * 首页竖屏短视频刷流：WebView 承载刷流 UI 与后台链接管理，ExoPlayer 覆盖层播放 MP4 / HLS(m3u8)。
 * 遵循《短视频刷流模块 · 软件师交接规格》第 1、3、5 节。
 */
class ShortFeedActivity : AppCompatActivity() {

    lateinit var webView: WebView
        private set

    private lateinit var playerOverlay: FrameLayout
    private lateinit var playerView: PlayerView
    private lateinit var coverView: ImageView
    private lateinit var titleView: TextView
    private lateinit var sourceView: TextView
    private lateinit var progressView: ProgressBar
    private lateinit var muteButton: Button
    private lateinit var likeButton: Button
    private lateinit var favButton: Button
    private var player: ExoPlayer? = null
    private var muted = true
    private var liked = false
    private var favorited = false
    private val handler = Handler(Looper.getMainLooper())
    private var progressRunnable: Runnable? = null
    private var touchStartX = 0f
    private var touchStartY = 0f
    private var coverJob: Thread? = null
    private var coverUrl = ""

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        WindowInsetsControllerCompat(window, window.decorView).isAppearanceLightStatusBars = false
        WindowInsetsControllerCompat(window, window.decorView).isAppearanceLightNavigationBars = false

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0B0B0F"))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            webViewClient = WebViewClient()
            addJavascriptInterface(ShortFeedBridge(this@ShortFeedActivity), "AndroidBridge")
        }

        playerOverlay = buildOverlay()
        playerOverlay.visibility = View.GONE

        val root = FrameLayout(this).apply {
            addView(webView, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            addView(playerOverlay, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
        }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val top = insets.getInsets(WindowInsetsCompat.Type.statusBars()).top
            val bottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
            webView.setPadding(0, top, 0, bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
        webView.loadUrl("file:///android_asset/web/index.html")
    }

    private fun roundButton(text: String): Button = Button(this).apply {
        this.text = text
        textSize = 18f
        setTextColor(Color.WHITE)
        background = ColorDrawable(Color.parseColor("#55000000"))
    }

    private fun buildOverlay(): FrameLayout {
        playerView = PlayerView(this).apply {
            useController = false
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            setBackgroundColor(Color.BLACK)
        }
        coverView = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            visibility = View.GONE
        }
        titleView = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 15f
            maxLines = 2
            setShadowLayer(3f, 0f, 1f, Color.BLACK)
        }
        sourceView = TextView(this).apply {
            setTextColor(Color.parseColor("#C7C7D1"))
            textSize = 11f
            maxLines = 1
        }
        progressView = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            progress = 0
        }
        muteButton = roundButton("🔇")
        likeButton = roundButton("♥")
        favButton = roundButton("★")
        val closeButton = roundButton("✕")
        val reloadButton = roundButton("↻").apply { textSize = 16f }
        val adminButton = roundButton("⚙").apply { textSize = 16f }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#66000000"))
            setPadding(16, 18, 8, 12)
            addView(titleView, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(reloadButton, LinearLayout.LayoutParams(44, 44))
            addView(adminButton, LinearLayout.LayoutParams(44, 44))
            addView(closeButton, LinearLayout.LayoutParams(44, 44))
        }
        val sideActions = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, 0, 14, 0)
            addView(likeButton, LinearLayout.LayoutParams(46, 46))
            addView(favButton, LinearLayout.LayoutParams(46, 46).apply { topMargin = 14 })
            addView(muteButton, LinearLayout.LayoutParams(46, 46).apply { topMargin = 14 })
        }
        val bottomInfo = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(16, 0, 76, 14)
            addView(sourceView)
            addView(progressView, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 10 })
        }
        val navLayer = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, 20)
            val prev = roundButton("▲ 上一条").apply { textSize = 12f }
            val next = roundButton("▼ 下一条").apply { textSize = 12f }
            prev.setOnClickListener { stepFeed(-1) }
            next.setOnClickListener { stepFeed(1) }
            addView(prev, LinearLayout.LayoutParams(0, 44, 1f).apply { rightMargin = 12 })
            addView(next, LinearLayout.LayoutParams(0, 44, 1f))
        }
        likeButton.setOnClickListener { toggleLike() }
        favButton.setOnClickListener { toggleFavorite() }
        muteButton.setOnClickListener { toggleMute() }
        closeButton.setOnClickListener {
            stopVideo()
            webView.evaluateJavascript("window.__shortfeedShowEmpty && window.__shortfeedShowEmpty()", null)
        }
        reloadButton.setOnClickListener {
            webView.evaluateJavascript("window.__shortfeedReload && window.__shortfeedReload()", null)
        }
        adminButton.setOnClickListener {
            stopVideo()
            webView.evaluateJavascript("window.__shortfeedSwitchView && window.__shortfeedSwitchView('admin')", null)
        }

        val frame = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(playerView, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            addView(coverView, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            ))
            addView(topBar, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.TOP })
            addView(sideActions, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.RIGHT or Gravity.BOTTOM
                bottomMargin = 150
            })
            addView(bottomInfo, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.BOTTOM })
            addView(navLayer, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { gravity = Gravity.BOTTOM })
        }
        frame.setOnTouchListener { v, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    touchStartX = event.x
                    touchStartY = event.y
                    !isOnButton(v, event.x, event.y)
                }
                MotionEvent.ACTION_UP -> {
                    val dy = touchStartY - event.y
                    val dx = kotlin.math.abs(touchStartX - event.x)
                    if (kotlin.math.abs(dy) > 50 && kotlin.math.abs(dy) > dx) {
                        stepFeed(if (dy > 0) 1 else -1)
                    }
                    false
                }
                else -> false
            }
        }
        return frame
    }

    private fun isOnButton(parent: View, x: Float, y: Float): Boolean {
        val loc = IntArray(2)
        parent.getLocationOnScreen(loc)
        val sx = loc[0] + x
        val sy = loc[1] + y
        fun walk(v: View): Boolean {
            if (v is Button && v.isShown) {
                val l = IntArray(2)
                v.getLocationOnScreen(l)
                if (sx >= l[0] && sx <= l[0] + v.width && sy >= l[1] && sy <= l[1] + v.height) return true
            }
            if (v is ViewGroup) {
                for (i in 0 until v.childCount) if (walk(v.getChildAt(i))) return true
            }
            return false
        }
        return walk(parent)
    }

    private fun stepFeed(delta: Int) {
        webView.evaluateJavascript("window.__shortfeedStep && window.__shortfeedStep($delta)", null)
    }

    private fun toggleLike() {
        liked = !liked
        likeButton.setBackgroundColor(Color.parseColor(if (liked) "#FFEC4899" else "#55000000"))
        webView.evaluateJavascript("window.__syncLike && window.__syncLike($liked)", null)
        webView.evaluateJavascript("window.__shortfeedNote && window.__shortfeedNote('liked', $liked)", null)
    }

    private fun toggleFavorite() {
        favorited = !favorited
        favButton.setBackgroundColor(Color.parseColor(if (favorited) "#FFF59E0B" else "#55000000"))
        webView.evaluateJavascript("window.__syncFav && window.__syncFav($favorited)", null)
        webView.evaluateJavascript("window.__shortfeedNote && window.__shortfeedNote('favorited', $favorited)", null)
    }

    fun syncInteractions(liked: Boolean, favorited: Boolean) {
        this.liked = liked
        this.favorited = favorited
        likeButton.setBackgroundColor(Color.parseColor(if (liked) "#FFEC4899" else "#55000000"))
        favButton.setBackgroundColor(Color.parseColor(if (favorited) "#FFF59E0B" else "#55000000"))
    }

    private fun ensurePlayer() {
        if (player != null) return
        player = ExoPlayer.Builder(this).build().apply {
            repeatMode = Player.REPEAT_MODE_ONE
            volume = if (muted) 0f else 1f
            addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (playbackState == Player.STATE_READY) {
                        coverView.visibility = View.GONE
                        webView.evaluateJavascript("window.__nativeReady && window.__nativeReady()", null)
                    }
                }
                override fun onPlayerError(error: PlaybackException) {
                    val msg = error.message ?: "视频播放失败"
                    stopVideo()
                    webView.evaluateJavascript(
                        "window.__nativeError && window.__nativeError(" + JSONObject.quote(msg) + ")", null
                    )
                }
            })
        }
        playerView.player = player
    }

    private fun loadCover(url: String) {
        coverJob?.interrupt()
        coverJob = null
        coverUrl = url
        if (url.isBlank()) {
            coverView.visibility = View.GONE
            coverView.setImageDrawable(null)
            return
        }
        coverView.visibility = View.VISIBLE
        coverView.setImageDrawable(null)
        val job = Thread {
            val current = Thread.currentThread()
            try {
                val conn = URL(url).openConnection()
                conn.connectTimeout = 5000
                conn.readTimeout = 5000
                val bmp = BitmapFactory.decodeStream(conn.getInputStream())
                runOnUiThread {
                    if (!current.isInterrupted && url == coverUrl && bmp != null) {
                        coverView.setImageBitmap(bmp)
                    }
                }
            } catch (_: Exception) {
                runOnUiThread { if (!current.isInterrupted && url == coverUrl) coverView.visibility = View.GONE }
            }
        }
        coverJob = job
        job.start()
    }

    fun playVideo(url: String, title: String, source: String = "", cover: String = "") {
        if (url.isBlank()) {
            stopVideo()
            return
        }
        playerOverlay.visibility = View.VISIBLE
        titleView.text = title
        sourceView.text = source
        loadCover(cover)
        ensurePlayer()
        // 先停旧再启新，避免切换瞬间出现双音轨
        player?.stop()
        player?.clearMediaItems()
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
                if (p != null && playerOverlay.visibility == View.VISIBLE && p.duration > 0) {
                    val cur = p.currentPosition
                    val dur = p.duration
                    progressView.progress = (cur * 1000 / dur).toInt().coerceIn(0, 1000)
                    webView.evaluateJavascript("window.__nativeProgress && window.__nativeProgress($cur, $dur)", null)
                }
                handler.postDelayed(this, 250)
            }
        }
        progressRunnable = task
        handler.postDelayed(task, 250)
    }

    fun stopVideo() {
        player?.stop()
        player?.clearMediaItems()
        coverJob?.interrupt()
        coverJob = null
        coverView.visibility = View.GONE
        playerOverlay.visibility = View.GONE
        progressRunnable?.let { handler.removeCallbacks(it) }
        progressRunnable = null
        progressView.progress = 0
        webView.evaluateJavascript("window.__nativeStopped && window.__nativeStopped()", null)
    }

    fun toggleMute(): Boolean {
        muted = !muted
        player?.volume = if (muted) 0f else 1f
        muteButton.text = if (muted) "🔇" else "🔊"
        webView.evaluateJavascript("window.__syncMute && window.__syncMute($muted)", null)
        return muted
    }

    fun backToFeed() {
        webView.evaluateJavascript("window.__shortfeedSwitchView && window.__shortfeedSwitchView('feed')", null)
    }

    fun exportConfig(): String {
        val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
        val file = File(dir, "links.json")
        file.writeText(ShortFeedConfigStore(this).getConfigJson(), Charsets.UTF_8)
        Toast.makeText(this, "已导出：${file.absolutePath}", Toast.LENGTH_LONG).show()
        return file.absolutePath
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (playerOverlay.visibility == View.VISIBLE) {
            stopVideo()
            webView.evaluateJavascript("window.__shortfeedShowEmpty && window.__shortfeedShowEmpty()", null)
            return
        }
        webView.evaluateJavascript(
            "(function(){ if (window.__shortfeedIsAdmin && window.__shortfeedIsAdmin()) { " +
                "window.__shortfeedSwitchView && window.__shortfeedSwitchView('feed'); return true; } return false; })()"
        ) { result ->
            if (result == "false") runOnUiThread { finish() }
        }
    }

    override fun onPause() {
        player?.pause()
        super.onPause()
    }

    override fun onStop() {
        player?.stop()
        player?.clearMediaItems()
        playerOverlay.visibility = View.GONE
        progressRunnable?.let { handler.removeCallbacks(it) }
        progressRunnable = null
        webView.evaluateJavascript("window.__nativeStopped && window.__nativeStopped()", null)
        super.onStop()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        coverJob?.interrupt()
        player?.release()
        player = null
        webView.destroy()
        super.onDestroy()
    }
}
