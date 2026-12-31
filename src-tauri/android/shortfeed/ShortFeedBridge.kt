package com.hghub.player.shortfeed

import android.content.Intent
import android.webkit.JavascriptInterface
import com.hghub.player.MainActivity
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** WebView 与原生层之间的桥接：配置读写、代理请求、原生播放器控制。 */
class ShortFeedBridge(private val activity: ShortFeedActivity) {

    @JavascriptInterface
    fun call(method: String, payloadJson: String?, callbackId: String) {
        val result: String = try {
            val payload = if (payloadJson.isNullOrBlank()) JSONObject() else JSONObject(payloadJson)
            when (method) {
                "getLinks" -> ShortFeedConfigStore(activity).getConfigJson()
                "saveLinks" -> {
                    ShortFeedConfigStore(activity).saveConfigJson(payload.toString())
                    """{"ok":true}"""
                }
                "proxy" -> ShortFeedProxyClient.request(
                    payload.optString("url"),
                    payload.optString("method", "GET"),
                    payload.optJSONObject("headers")
                ).toString()
                "playVideo" -> {
                    val url = payload.optString("url")
                    val title = payload.optString("title")
                    val source = payload.optString("source")
                    val cover = payload.optString("cover")
                    activity.runOnUiThread { activity.playVideo(url, title, source, cover) }
                    """{"ok":true}"""
                }
                "stopVideo" -> {
                    activity.runOnUiThread { activity.stopVideo() }
                    """{"ok":true}"""
                }
                "toggleMute" -> {
                    val mutedRef = AtomicReference(true)
                    val latch = CountDownLatch(1)
                    activity.runOnUiThread {
                        try {
                            mutedRef.set(activity.toggleMute())
                        } finally {
                            latch.countDown()
                        }
                    }
                    latch.await(2, TimeUnit.SECONDS)
                    """{"muted":${mutedRef.get()}}"""
                }
                "setInteractions" -> {
                    val liked = payload.optBoolean("liked", false)
                    val favorited = payload.optBoolean("favorited", false)
                    activity.runOnUiThread { activity.syncInteractions(liked, favorited) }
                    """{"ok":true}"""
                }
                "exportConfig" -> {
                    val path = activity.exportConfig()
                    JSONObject().put("ok", true).put("path", path).toString()
                }
                "openLegacyHome" -> {
                    activity.runOnUiThread {
                        activity.startActivity(Intent(activity, MainActivity::class.java))
                    }
                    """{"ok":true}"""
                }
                "backToFeed" -> {
                    activity.runOnUiThread { activity.backToFeed() }
                    """{"ok":true}"""
                }
                else -> JSONObject().put("ok", false).put("error", "unknown method: $method").toString()
            }
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: e.toString()).toString()
        }
        activity.runOnUiThread {
            activity.webView.evaluateJavascript(
                "window.__nativeResolve && window.__nativeResolve(" +
                    JSONObject.quote(callbackId) + ", " + JSONObject.quote(result) + ")",
                null
            )
        }
    }
}
