// SPDX-License-Identifier: GPL-3.0-only
package com.duanjuya.core

import org.json.JSONObject
import java.net.URI

/** A runtime-overridable set of upstream playback endpoints. */
data class PlaybackEndpoints(
    val shortplayUrl: String,
    val phoenixUrl: String,
    val fallbackUserAgent: String,
    val source: String = "内置",
    val updatedAt: Long = 0L,
) {
    fun toJson(): String = JSONObject()
        .put("shortplayUrl", shortplayUrl)
        .put("phoenixUrl", phoenixUrl)
        .put("fallbackUserAgent", fallbackUserAgent)
        .put("source", source)
        .put("updatedAt", updatedAt)
        .toString()

    companion object {
        val BUILTIN = PlaybackEndpoints(
            shortplayUrl = PlayerDeviceSource.SHORTPLAY_URL,
            phoenixUrl = PlayerDeviceSource.PHOENIX_URL,
            fallbackUserAgent = PlayerDeviceSource.FALLBACK_USER_AGENT,
        )

        fun fromJson(json: String): PlaybackEndpoints {
            val o = JSONObject(json)
            return PlaybackEndpoints(
                shortplayUrl = o.getString("shortplayUrl"),
                phoenixUrl = o.getString("phoenixUrl"),
                fallbackUserAgent = o.getString("fallbackUserAgent"),
                source = o.optString("source", "GitHub"),
                updatedAt = o.optLong("updatedAt", System.currentTimeMillis()),
            )
        }
    }
}

/** Holds the active playback endpoints; values are process-local and never replace source code. */
object PlaybackEndpointOverride {
    @Volatile private var current: PlaybackEndpoints? = null
    val active: PlaybackEndpoints get() = current ?: PlaybackEndpoints.BUILTIN
    val isOverridden get() = current != null

    /** Returns null on success, or a human-readable reason why the config was rejected. */
    fun validate(value: PlaybackEndpoints): String? {
        val problems = listOf(
            checkEndpoint("短播放端口", value.shortplayUrl),
            checkEndpoint("主播放端口", value.phoenixUrl),
            if (value.fallbackUserAgent.isBlank() || value.fallbackUserAgent.length > 512) "兼容 User-Agent 无效" else null,
        ).filterNotNull()
        return problems.firstOrNull()
    }

    private fun checkEndpoint(label: String, url: String): String? {
        if (url.length > 4096) return "$label 地址过长"
        // URI rejects braces; substitute placeholders with inert values before parsing.
        val probe = url.replace("{install_id}", "1").replace("{device_id}", "1")
            .replace("{cdid}", "1").replace("{secret_key}", "1").replace("{openudid}", "1")
        val parsed = try { URI(probe) } catch (_: Exception) { return "$label 地址格式异常" }
        if (parsed.scheme != "https") return "$label 必须使用 HTTPS"
        val host = parsed.host?.lowercase().orEmpty()
        if (host != "fqnovel.com" && !host.endsWith(".fqnovel.com")) return "$label 域名不受信任"
        if (!url.contains("{install_id}") || !url.contains("{device_id}")) return "$label 缺少设备参数占位符"
        return null
    }

    /** Applies a validated config. On failure, the previously active config is untouched. */
    fun install(value: PlaybackEndpoints): String? {
        validate(value)?.let { return it }
        current = value
        return null
    }

    fun clear() { current = null }
}
