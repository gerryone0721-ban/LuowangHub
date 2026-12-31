// SPDX-License-Identifier: GPL-3.0-only
package com.duanjuya.core

import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * Reads the latest playback endpoint constants from the upstream GitHub source.
 * Mirrors are tried in order so mainland TV networks can reach the file.
 */
object EndpointSync {
    const val SOURCE_URL =
        "https://raw.githubusercontent.com/N3urda/hongguoTV/main/kotlin-tv/core/src/main/kotlin/com/hongguotv/core/PlayerSource.kt"
    private const val MAX_BYTES = 512 * 1024
    private val routes = listOf(
        "" to "GitHub 直连",
        "https://ghfast.top/" to "ghfast 镜像",
        "https://gh-proxy.org/" to "gh-proxy 镜像",
    )
    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .callTimeout(20, TimeUnit.SECONDS)
        .build()

    data class Result(val endpoints: PlaybackEndpoints, val route: String)

    /** Parses constants out of a PlayerSource.kt source snapshot. Pure function for tests. */
    fun parse(source: String): PlaybackEndpoints {
        fun constant(name: String): String {
            val match = Regex("""const\s+val\s+$name\s*=\s*"([^"]+)"""").find(source)
                ?: throw IOException("上游源码缺少 $name")
            return match.groupValues[1]
                .replace("\\\"", "\"")
                .replace("\\\\", "\\")
        }
        val parsed = PlaybackEndpoints(
            shortplayUrl = constant("SHORTPLAY_URL"),
            phoenixUrl = constant("PHOENIX_URL"),
            fallbackUserAgent = constant("FALLBACK_USER_AGENT"),
            source = "GitHub",
            updatedAt = System.currentTimeMillis(),
        )
        PlaybackEndpointOverride.validate(parsed)?.let { throw IOException(it) }
        return parsed
    }

    /** Tries all routes; throws with the last failure when every route is unavailable. */
    fun fetch(): Result {
        var last: IOException? = null
        for ((prefix, label) in routes) {
            val url = prefix + SOURCE_URL
            try {
                val request = Request.Builder()
                    .url(url)
                    .header("User-Agent", "Duanjuya-EndpointSync/1.0")
                    .header("Cache-Control", "no-cache")
                    .build()
                val text = client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
                    val body = response.body ?: throw IOException("响应为空")
                    val out = ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    body.byteStream().use { input ->
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            if (out.size() + n > MAX_BYTES) throw IOException("响应过大")
                            out.write(buffer, 0, n)
                        }
                    }
                    String(out.toByteArray(), Charsets.UTF_8)
                }
                return Result(parse(text), label)
            } catch (error: IOException) {
                last = error
            }
        }
        throw IOException("三条线路均无法获取最新端口（${last?.message ?: "未知错误"}）")
    }
}
