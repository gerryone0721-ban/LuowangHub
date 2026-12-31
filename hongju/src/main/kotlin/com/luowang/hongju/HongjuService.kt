// 红剧（红果短剧）服务层：封装 duanjuya core 的登录、推荐流、搜索、收藏与播放解析。
// 同一份代码同时用于 PC 端 JVM 伴生服务与 Android 端 Kotlin 插件。
package com.luowang.hongju

import com.duanjuya.core.*
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject

class HongjuService(private val stateFile: File? = null) {
    private val http: OkHttpClient =
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .callTimeout(60, TimeUnit.SECONDS)
            .build()
    private val repo = ContentRepository(http = http)
    private val cloud = CloudAccountClient(http)
    private val danmakuHttp: OkHttpClient = http.newBuilder().callTimeout(25, TimeUnit.SECONDS).build()
    private val timedComments: TimedComments by lazy { TimedComments(http = danmakuHttp) }
    private val loginLock = Any()
    private val feedLock = Any()
    private var webLogin: WebLogin? = null
    private var feedCursor: RecommendationCursor? = null
    private var feedPageNo = 0
    // 与短剧吖一致：推荐流的注册身份在服务生命周期内固定复用，
    // 否则每次请求都像「换了身份」，服务端分页会话会被重置、反复返回同一批冷启动内容。
    private val feedSession: PlaybackDeviceSession by lazy { PlaybackDeviceSession() }
    private val feedCursorFile: File? = stateFile?.let { File(it.parentFile, "hongju_feed_cursor.json") }
    private val videos = LinkedHashMap<String, VideoHandle>(8, 0.75f, true)
    private val coverPool =
        Executors.newFixedThreadPool(3) { runnable ->
            Thread(runnable, "hongju-cover").apply { isDaemon = true }
        }
    private val coverCache =
        java.util.Collections.synchronizedMap(
            object : LinkedHashMap<String, String>(64, 0.75f, true) {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean =
                    size > 400
            },
        )

    @Volatile private var credentials: AccountCredentials? = loadCredentials()

    private class VideoHandle(val video: RemoteVideo, val quality: String) {
        val lock = Any()
    }

    // ---------- 本机收藏（不要求登录红果，保存在本地文件） ----------

    private val favoritesFile: File? = stateFile?.let { File(it.parentFile, "hongju_favorites.json") }
    private val localFavorites = LinkedHashMap<String, JSONObject>()

    init {
        loadLocalFavorites()
    }

    private fun loadLocalFavorites() {
        val file = favoritesFile ?: return
        try {
            if (!file.isFile) return
            val text = file.readText(Charsets.UTF_8)
            if (text.isBlank()) return
            val arr = JSONArray(text)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id")
                if (id.isNotEmpty()) localFavorites[id] = obj
            }
        } catch (_: Exception) {
        }
    }

    private fun saveLocalFavorites() {
        val file = favoritesFile ?: return
        try {
            file.parentFile?.mkdirs()
            val arr = JSONArray()
            localFavorites.values.forEach { arr.put(it) }
            file.writeText(arr.toString(), Charsets.UTF_8)
        } catch (_: Exception) {
        }
    }

    // ---------- 凭据存取 ----------

    private fun loadCredentials(): AccountCredentials? {
        val file = stateFile ?: return null
        return try {
            if (!file.isFile) return null
            val text = file.readText(Charsets.UTF_8)
            if (text.isBlank()) null else AccountCredentials.fromJson(text)
        } catch (_: Exception) {
            null
        }
    }

    private fun saveCredentials(value: AccountCredentials?) {
        credentials = value
        val file = stateFile ?: return
        try {
            if (value == null) {
                if (file.exists()) file.delete()
            } else {
                file.parentFile?.mkdirs()
                file.writeText(value.toJson(), Charsets.UTF_8)
            }
        } catch (_: Exception) {
        }
    }

    private fun requireCredentials(): AccountCredentials =
        credentials ?: throw IOException("请先登录红果账号")

    // ---------- 统一入口 ----------

    fun handle(action: String, args: JSONObject): String {
        return try {
            val data: Any =
                when (action) {
                    "home" -> pageJson(repo.home(args.optInt("page", 1).coerceIn(1, 100)))
                    "discover" -> {
                        val category = args.optString("category", "mix").trim().lowercase()
                        if (category == "mix") mixDiscoverJson(args.optInt("page", 1))
                        else discoverJson(category, args.optInt("page", 1))
                    }
                    "search" -> {
                        val q = args.optString("q").trim()
                        if (q.isEmpty()) throw IOException("请输入搜索关键词")
                        pageJson(repo.search(q, args.optInt("page", 1).coerceIn(1, 100)))
                    }
                    "feed" -> feedJson(args.optInt("page", 1), args.optBoolean("reset", false))
                    "feedSeen" -> feedSeenJson(args.optString("id"))
                    "detail" -> detailJson(args.optString("id"))
                    "related" -> relatedJson(args.optString("id"), args.optString("title"))
                    "play" -> playJson(args.optString("episode"))
                    "account" -> accountJson()
                    "loginQr" -> loginQrJson()
                    "loginQrPoll" -> loginQrPollJson()
                    "loginSend" -> loginSendJson(args.optString("mobile"))
                    "loginVerify" -> loginVerifyJson(args.optString("code"))
                    "logout" -> {
                        saveCredentials(null)
                        JSONObject().put("signedIn", false)
                    }
                    "favorites" -> favoritesJson()
                    "favoriteAdd" -> favoriteAddJson(args)
                    "prefetch" -> prefetchJson(args.optString("episode"))
                    "danmaku" -> danmakuJson(args)
                    "ladder" -> ladderJson(args.optString("episode"))
                    else -> throw IOException("未知操作：$action")
                }
            JSONObject().put("ok", true).put("data", data).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", friendly(e)).toString()
        }
    }

    private fun friendly(e: Throwable): String {
        val msg = e.message?.trim().orEmpty()
        return if (msg.isEmpty()) (e.javaClass.simpleName.ifEmpty { "操作失败" }) else msg
    }

    // ---------- JSON 组装 ----------

    private fun seriesJson(s: Series) =
        JSONObject()
            .put("id", s.id)
            .put("title", s.title)
            .put("cover", s.cover)
            .put("description", s.description)
            .put("badge", s.badge)
            .put("tags", s.tags)

    private fun pageJson(page: CatalogPage): JSONObject {
        val items = JSONArray()
        enrichCovers(page.items).forEach { items.put(seriesJson(it)) }
        return JSONObject().put("items", items).put("hasMore", page.hasMore)
    }

    private fun isHeicCover(url: String) = url.contains(".heic", ignoreCase = true)

    /**
     * 推荐流与收藏里的封面是 HEIC 链接，桌面 WebView（Chromium）无法解码。
     * 对这些作品并发补拉一次详情接口换取 JPEG/WebP 封面，结果做 LRU 缓存；
     * 补拉失败或超时时保留原链接，不阻塞主流程。
     */
    private fun enrichCovers(items: List<Series>): List<Series> {
        if (items.none { isHeicCover(it.cover) }) return items
        val futures =
            items.map { series ->
                if (!isHeicCover(series.cover)) {
                    null
                } else {
                    coverPool.submit<Pair<String, String?>> {
                        val cached = coverCache[series.id]
                        if (cached != null) {
                            series.id to cached
                        } else {
                            val better =
                                runCatching {
                                    ContentRepository(http = http).detail(series.id).series.cover
                                }
                                    .getOrNull()
                            if (!better.isNullOrBlank() && !isHeicCover(better)) {
                                coverCache[series.id] = better
                                series.id to better
                            } else {
                                series.id to null
                            }
                        }
                    }
                }
            }
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(6500)
        val resolved = HashMap<String, String>()
        futures.forEach { future ->
            if (future == null) return@forEach
            try {
                val remaining = deadline - System.nanoTime()
                val (id, cover) = future.get(maxOf(1L, remaining), TimeUnit.NANOSECONDS)
                if (cover != null) resolved[id] = cover
            } catch (_: Exception) {
                future.cancel(true)
            }
        }
        return items.map { item -> resolved[item.id]?.let { item.copy(cover = it) } ?: item }
    }

    /** 全类型混合池：真人剧 / 漫剧 / AI 剧各取同一页码的一页，合并去重后打乱顺序。 */
    private fun mixDiscoverJson(requestPage: Int): JSONObject {
        val page = requestPage.coerceIn(1, 100)
        val merged = LinkedHashMap<String, Series>()
        var hasMore = false
        var totalPages = 0
        var lastError: Exception? = null
        for (category in DramaCategory.entries) {
            try {
                val result = repo.discover(category, "", page)
                result.items.forEach { merged.putIfAbsent(it.id, it) }
                if (result.hasMore) hasMore = true
                result.discovery?.let { info -> totalPages = maxOf(totalPages, info.totalPages) }
            } catch (e: Exception) {
                lastError = e
            }
        }
        if (merged.isEmpty()) throw lastError ?: IOException("分类内容加载失败")
        val shuffled = merged.values.shuffled()
        val out = pageJson(CatalogPage(shuffled, hasMore))
        out.put("page", page)
        out.put("category", "mix")
        if (totalPages > 0) out.put("totalPages", totalPages)
        return out
    }

    /** 分类找剧：real=真人剧 / comic=漫剧 / ai=AI 剧，用于随心看混合抽取全类型内容。 */
    private fun discoverJson(categoryKey: String, requestPage: Int): JSONObject {
        val category =
            when (categoryKey.trim().lowercase()) {
                "comic" -> DramaCategory.COMIC
                "ai" -> DramaCategory.AI
                else -> DramaCategory.REAL
            }
        val page = requestPage.coerceIn(1, 100)
        val result = repo.discover(category, "", page)
        val out = pageJson(result)
        out.put("page", page)
        out.put("category", category.name.lowercase())
        result.discovery?.let { info ->
            out.put("totalPages", info.totalPages)
            out.put("pageSize", info.pageSize)
        }
        return out
    }

    private fun detailJson(id: String): JSONObject {        if (!id.matches(Regex("[0-9]{1,30}"))) throw IOException("作品编号无效")
        val detail = repo.detail(id)
        val episodes = JSONArray()
        detail.episodes.forEachIndexed { index, ep ->
            episodes.put(JSONObject().put("id", ep).put("index", index + 1).put("title", "第 ${index + 1} 集"))
        }
        return JSONObject().put("series", seriesJson(detail.series)).put("episodes", episodes)
    }

    /** 相关剧集：红果详情页的「相关作品」（同系列不同季、同 IP 等），按与当前作品的贴近程度排序。 */
    private fun relatedJson(id: String, title: String): JSONObject {
        val clean = id.trim()
        if (!clean.matches(Regex("[0-9]{1,30}"))) throw IOException("作品编号无效")
        val rows = repo.related(clean)
        val current = Series(clean, title.trim(), "", "", "")
        val sorted = if (current.title.isBlank()) rows else RelatedWorks.ordered(current, rows)
        val series = enrichCovers(sorted.map { it.series })
        val items = JSONArray()
        sorted.forEachIndexed { index, row ->
            val cover = series.getOrNull(index)?.cover ?: row.series.cover
            items.put(
                seriesJson(row.series.copy(cover = cover))
                    .put("season", row.season)
                    .put("label", row.label)
                    .put("upcoming", row.upcoming)
                    .put("seasonIndex", row.seasonIndex)
            )
        }
        return JSONObject().put("items", items)
    }

    // ---------- 随心看（推荐流） ----------

    private fun loadFeedCursor(): RecommendationCursor? {
        val file = feedCursorFile ?: return null
        return try {
            if (!file.isFile) return null
            val text = file.readText(Charsets.UTF_8)
            if (text.isBlank()) return null
            RecommendationCursor().also { if (!it.restore(text)) return null }
        } catch (_: Exception) {
            null
        }
    }

    private fun saveFeedCursor(cursor: RecommendationCursor?) {
        val file = feedCursorFile ?: return
        try {
            if (cursor == null) {
                if (file.exists()) file.delete()
                return
            }
            file.parentFile?.mkdirs()
            file.writeText(cursor.snapshot(), Charsets.UTF_8)
        } catch (_: Exception) {
        }
    }

    /**
     * 随心看推荐流，与短剧吖手机端「推荐 · 随心看」同一套规则：
     * 官方推荐接口按 cursor（session_id + offset + 已展示去重）逐批续拉；冷启动先恢复上次的游标接着刷，
     * 只有 reset=true（换一批）才丢弃旧会话从头开始。
     */
    private fun feedJson(requestPage: Int, reset: Boolean): JSONObject {
        synchronized(feedLock) {
            if (reset || feedCursor == null) {
                val cursor =
                    if (reset) {
                        saveFeedCursor(null)
                        RecommendationCursor()
                    } else {
                        loadFeedCursor() ?: RecommendationCursor()
                    }
                feedCursor = cursor
                feedPageNo = 0
            }
            val cursor = feedCursor!!
            val target = feedPageNo + 1
            try {
                val page =
                    RecommendationFeed(
                        http,
                        credentials,
                        cursor,
                        playbackSession = feedSession,
                    )
                        .page(target)
                feedPageNo = target
                saveFeedCursor(cursor)
                val out = pageJson(page)
                out.put("page", target)
                if (page.trialHints.isNotEmpty()) {
                    val hints = JSONObject()
                    page.trialHints.forEach { (id, hint) ->
                        hints.put(
                            id,
                            JSONObject()
                                .put("episodeId", hint.episodeId)
                                .put("episodeCount", hint.episodeCount),
                        )
                    }
                    out.put("trialHints", hints)
                }
                return out
            } catch (e: NoNewRecommendationsException) {
                // 这一轮游标已没有新作品：保留已看过的去重快照，等用户「再刷一轮」时 reset。
                saveFeedCursor(cursor)
                feedCursor = null
                feedPageNo = 0
                return JSONObject()
                    .put("items", JSONArray())
                    .put("hasMore", false)
                    .put("exhausted", true)
                    .put("page", requestPage)
            }
        }
    }

    /** 记录随心看里已展示的作品（与短剧吖 noteDisplayed 一致），后续推荐会过滤掉已看过的。 */
    private fun feedSeenJson(id: String): JSONObject {
        val clean = id.trim()
        if (!clean.matches(Regex("[0-9]{1,30}"))) return JSONObject().put("seen", false)
        synchronized(feedLock) {
            val cursor =
                feedCursor
                    ?: run {
                        val restored = loadFeedCursor() ?: RecommendationCursor()
                        feedCursor = restored
                        feedPageNo = 0
                        restored
                    }
            cursor.markSeen(clean)
            saveFeedCursor(cursor)
            return JSONObject().put("seen", true)
        }
    }

    // ---------- 账户 / 登录 ----------

    private fun profileJson(profile: CloudProfile) =
        JSONObject().put("id", profile.id).put("nickname", profile.nickname)

    private fun accountJson(): JSONObject {
        val creds = credentials ?: return JSONObject().put("signedIn", false)
        val out = JSONObject().put("signedIn", true)
        try {
            out.put("profile", profileJson(cloud.profile(creds)))
        } catch (e: AccountNotProvisionedException) {
            // 会话有效但该手机号还没有红果账号资料
            out.put("signedIn", true).put("warning", friendly(e))
        } catch (e: Exception) {
            // 凭据失效：清理本地登录态，避免界面误显示为已登录
            saveCredentials(null)
            return JSONObject().put("signedIn", false).put("expired", true).put("warning", friendly(e))
        }
        return out
    }

    private fun loginQrJson(): JSONObject {
        synchronized(loginLock) {
            val qr = WebLogin(http).also { webLogin = it }.qr()
            return JSONObject()
                .put("image", "data:image/png;base64," + okio.ByteString.of(*qr.image).base64())
                .put("expiresIn", qr.expiresIn)
        }
    }

    private fun loginQrPollJson(): JSONObject {
        synchronized(loginLock) {
            val wl = webLogin ?: throw IOException("请先获取二维码")
            val confirmed = wl.poll()
            if (!confirmed) return JSONObject().put("state", "pending")
            val creds = wl.credentials()
            val profile = cloud.profile(creds)
            saveCredentials(creds)
            webLogin = null
            return JSONObject()
                .put("state", "confirmed")
                .put("signedIn", true)
                .put("profile", profileJson(profile))
        }
    }

    private fun loginSendJson(mobile: String): JSONObject {
        synchronized(loginLock) {
            val number = mobile.trim()
            if (!number.matches(Regex("^\\+?[0-9]{6,15}$"))) throw IOException("请输入正确的手机号")
            val wl = webLogin ?: WebLogin(http).also { webLogin = it }
            val sent = wl.send(number)
            return JSONObject()
                .put("mobile", sent.maskedMobile)
                .put("retrySeconds", sent.retrySeconds)
        }
    }

    private fun loginVerifyJson(code: String): JSONObject {
        synchronized(loginLock) {
            val wl = webLogin ?: throw IOException("请先获取验证码")
            val creds = wl.verify(code.trim())
            val profile = cloud.profile(creds)
            saveCredentials(creds)
            webLogin = null
            return JSONObject()
                .put("signedIn", true)
                .put("profile", profileJson(profile))
        }
    }

    // ---------- 收藏（以本机收藏为主，登录红果后顺带合并账号云收藏） ----------

    private fun seriesItemJson(s: Series, collectedAt: Long) =
        JSONObject()
            .put("id", s.id)
            .put("title", s.title)
            .put("cover", s.cover)
            .put("description", s.description)
            .put("badge", s.badge)
            .put("tags", s.tags)
            .put("collectedAt", collectedAt)

    private fun favoritesJson(): JSONObject {
        val items = JSONArray()
        val seen = HashSet<String>()
        // 本机收藏：最新收藏的排在前面，不登录也能看
        localFavorites.values.sortedByDescending { it.optLong("collectedAt") }.forEach { obj ->
            if (seen.add(obj.optString("id"))) items.put(obj)
        }
        // 已登录红果账号时合并云收藏；网络失败不影响本机收藏
        val creds = credentials
        if (creds != null) {
            val rows = runCatching { cloud.favorites(creds) }.getOrNull()
            if (rows != null) {
                val extra = rows.filter { it.series.id !in seen }
                val enriched =
                    if (extra.isEmpty()) emptyMap()
                    else runCatching { enrichCovers(extra.map { it.series }) }.getOrNull()?.associateBy { it.id } ?: emptyMap()
                rows.forEach { fav ->
                    if (!seen.add(fav.series.id)) return@forEach
                    val s = enriched[fav.series.id] ?: fav.series
                    items.put(seriesItemJson(s, fav.collectedAt))
                }
            }
        }
        return JSONObject().put("items", items)
    }

    private fun pickText(series: JSONObject?, existing: JSONObject?, key: String): String {
        val fresh = series?.optString(key).orEmpty().trim()
        if (fresh.isNotEmpty()) return fresh
        return existing?.optString(key).orEmpty()
    }

    private fun favoriteAddJson(args: JSONObject): JSONObject {
        val id = args.optString("id").trim()
        if (!id.matches(Regex("[0-9]{1,30}"))) throw IOException("作品编号无效")
        val add = args.optBoolean("add", true)
        if (add) {
            val series = args.optJSONObject("series")
            val existing = localFavorites[id]
            val obj =
                JSONObject()
                    .put("id", id)
                    .put("title", pickText(series, existing, "title"))
                    .put("cover", pickText(series, existing, "cover"))
                    .put("description", pickText(series, existing, "description"))
                    .put("badge", pickText(series, existing, "badge"))
                    .put("tags", pickText(series, existing, "tags"))
                    .put("collectedAt", existing?.optLong("collectedAt")?.takeIf { it > 0 } ?: System.currentTimeMillis())
            localFavorites[id] = obj
            saveLocalFavorites()
        } else if (localFavorites.remove(id) != null) {
            saveLocalFavorites()
        }
        // 已登录时尽力同步到红果账号收藏，失败不影响本机收藏
        val creds = credentials
        if (creds != null) runCatching { cloud.setFavorite(creds, id, add) }
        return favoritesJson()
    }

    // ---------- 播放（视频流解密由 RemoteVideo 承担，由调用方按 Range 转发） ----------

    /** 调试：查看某一集可用清晰度与编码。 */
    private fun ladderJson(episode: String): JSONObject {
        if (!episode.matches(Regex("[0-9]{1,30}"))) throw IOException("剧集编号无效")
        val ladder = repo.streamLadderWithCompatibility(episode)
        val arr = JSONArray()
        ladder.renditions.forEach { r ->
            arr.put(
                JSONObject()
                    .put("codec", r.codec)
                    .put("quality", r.quality)
                    .put("width", r.width ?: 0)
                    .put("height", r.height ?: 0)
                    .put("encrypted", r.key != null),
            )
        }
        return JSONObject().put("renditions", arr)
    }

    private fun playJson(episode: String): JSONObject {
        val handle = openVideo(episode)
        return JSONObject().put("total", handle.video.total).put("quality", handle.quality)
    }

    /** 预取下一部：解析片源并把开头约 2MB 数据预读进内存，滑到该剧时可立即起播。 */
    private fun prefetchJson(episode: String): JSONObject {
        val handle = openVideo(episode)
        synchronized(handle.lock) {
            runCatching { handle.video.warm(WARM_BYTES) }
        }
        return JSONObject().put("total", handle.video.total).put("quality", handle.quality)
    }

    /**
     * 时间轴弹幕：读取 [start, duration) 时间段内的弹幕。
     * 返回体里的 nextMS / nextCursor / hasMore 用于向后翻页，duration 传视频总时长（毫秒）。
     */
    private fun danmakuJson(args: JSONObject): JSONObject {
        val series = args.optString("series").trim()
        val episode = args.optString("episode").trim()
        if (!series.matches(Regex("[0-9]{6,30}")) || !episode.matches(Regex("[0-9]{6,30}"))) {
            throw IOException("作品或剧集编号无效")
        }
        val duration = args.optLong("duration", 0L)
        if (duration <= 0L || duration > 86_400_000L) throw IOException("视频时长无效")
        val start = args.optLong("start", 0L).coerceAtLeast(0L)
        if (start >= duration) throw IOException("弹幕时间段无效")
        return timedComments.read(series, episode, start, duration, args.optString("cursor", ""))
    }

    /** 解析（或复用）某一集的 RemoteVideo；网络解析放在锁外，避免阻塞正在播放的视频读取。 */
    private fun openVideo(episode: String): VideoHandle {
        if (!episode.matches(Regex("[0-9]{1,30}"))) throw IOException("剧集编号无效")
        synchronized(videos) { videos[episode]?.let { return it } }
        val ladder = repo.streamLadderWithCompatibility(episode)
        val avc = setOf("h264", "avc", "avc1", "avc3")
        val rendition =
            ladder.select(720, supported = { it.codec.lowercase() in avc })
                ?: ladder.select(1080)
                ?: throw IOException("没有可播放的清晰度，请稍后再试或选择其他剧集")
        val info = rendition.toStreamInfo()
        val video = RemoteVideo(http, info)
        try {
            video.prepare()
        } catch (e: Exception) {
            video.close()
            throw e
        }
        val handle = VideoHandle(video, info.quality)
        synchronized(videos) {
            videos[episode]?.let { existing ->
                video.close()
                return existing
            }
            // 只保留最近使用的 4 个播放句柄（当前 + 预取的后两部），超出时淘汰最久未用的
            videos[episode] = handle
            while (videos.size > 4) {
                val eldest = videos.keys.first()
                videos.remove(eldest)?.video?.close()
            }
            return handle
        }
    }

    fun videoTotal(episode: String): Long = openVideo(episode).video.total

    fun videoQuality(episode: String): String = openVideo(episode).quality

    /** 读取 [start, start+length) 的解密后字节；length 必须不超过 1 MiB（RemoteVideo 限制）。 */
    fun readVideo(episode: String, start: Long, length: Int): ByteArray {
        val handle = openVideo(episode)
        val video = handle.video
        val total = video.total
        if (start < 0 || start >= total || length <= 0) return ByteArray(0)
        val capped = minOf(length, MAX_READ_BYTES)
        synchronized(handle.lock) { return video.read(start, capped) }
    }

    @Synchronized
    fun closeVideos() {
        synchronized(videos) {
            videos.values.forEach { runCatching { it.video.close() } }
            videos.clear()
        }
    }

    private companion object {
        const val WARM_BYTES = 2 * 1024 * 1024
        const val MAX_READ_BYTES = 512 * 1024
    }
}
