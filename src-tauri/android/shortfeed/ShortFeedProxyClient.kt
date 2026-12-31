package com.hghub.player.shortfeed

import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * 通用 HTTP 代理：由 APP 直接发请求，彻底规避 WebView 的跨域限制。
 * 返回结构遵循规格 2.3 节：ok / status / contentType / elapsedMs / body / finalUrl / truncated。
 * 若源站返回 Cloudflare 等人机验证页，改由内置真实 WebView 自动过验证并取回数据（见 ShortFeedWebFetcher）。
 */
object ShortFeedProxyClient {

    private val hopByHop = setOf(
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "content-length", "host", "accept-encoding"
    )

    // 识别 Cloudflare / 通用人机验证页（HTML + 挑战标记）
    private val challengeMarkers = Regex(
        "Just a moment|cf-chl|challenge-platform|__cf_chl|Attention Required|cf-turnstile|" +
            "Verifying you are human|Checking your browser|Enable JavaScript and cookies to continue|" +
            "Please complete the security check",
        RegexOption.IGNORE_CASE
    )

    /**
     * 判断响应是不是源站的人机验证页（而不是正常接口数据）。
     * 只有「HTML 页面 + 验证特征文本」才判定为验证页，避免把正常 JSON 误判。
     */
    fun looksLikeChallenge(status: Int, contentType: String?, body: String?): Boolean {
        val text = body ?: return false
        if (text.isBlank()) return false
        val ct = (contentType ?: "").lowercase()
        val html = ct.contains("text/html") || text.trimStart().startsWith("<")
        if (!html) return false
        return challengeMarkers.containsMatchIn(text)
    }

    // 试用版兼容自签名/过期证书的本地测试服务；正式发布请改回系统默认信任链。
    private val client: OkHttpClient by lazy {
        val trustAll = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val ssl = SSLContext.getInstance("TLS").apply {
            init(null, arrayOf(trustAll), SecureRandom())
        }
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .sslSocketFactory(ssl.socketFactory, trustAll)
            .hostnameVerifier { _, _ -> true }
            .build()
    }

    private const val MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

    private fun originOf(url: String): String =
        try {
            val parsed = java.net.URI(url)
            if (parsed.scheme != null && parsed.host != null) "${parsed.scheme}://${parsed.host}" + (if (parsed.port > 0) ":${parsed.port}" else "") else ""
        } catch (_: Exception) {
            ""
        }

    fun request(url: String, method: String, headers: JSONObject?): JSONObject {
        val started = System.currentTimeMillis()
        if (url.isBlank()) return JSONObject().put("ok", false).put("status", 0).put("error", "链接不能为空")
        val m = (method.ifBlank { "GET" }).uppercase()

        // 先取出请求体与 Content-Type，便于 OkHttp 与内置浏览器两条通道共用
        var bodyText = ""
        var contentType = "application/json"
        val headerKeys = headers?.keys()
        if (headerKeys != null) {
            while (headerKeys.hasNext()) {
                val k = headerKeys.next()
                val v = headers.optString(k)
                if (k.lowercase() == "body") {
                    bodyText = v
                } else if (k.equals("Content-Type", ignoreCase = true)) {
                    contentType = v
                }
            }
        }

        // 本次会话里该源站已由内置浏览器通过人机验证：直接走浏览器通道，省掉每次先撞一次验证页
        if (ShortFeedWebFetcher.isCleared(url)) {
            ShortFeedWebFetcher.fetch(url, m, headers)?.let { return it }
        }

        val result = try {
            val builder = Request.Builder().url(url)
            // 补齐浏览器默认请求头：Cloudflare 等源站会按 UA/客户端提示把 okhttp 判为机器人并返回挑战页。
            // 用户在该链接配置里显式填写的同名请求头会在后面覆盖这些默认值。
            val origin = originOf(url)
            builder.header("User-Agent", MOBILE_UA)
            builder.header("Accept", "application/json, text/plain, */*")
            builder.header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
            if (origin.isNotEmpty()) {
                builder.header("Referer", "$origin/")
                builder.header("Sec-Fetch-Dest", "empty")
                builder.header("Sec-Fetch-Mode", "cors")
                builder.header("Sec-Fetch-Site", "same-origin")
            }
            builder.header("sec-ch-ua", "\"Chromium\";v=\"131\", \"Google Chrome\";v=\"131\", \"Not_A Brand\";v=\"24\"")
            builder.header("sec-ch-ua-mobile", "?1")
            builder.header("sec-ch-ua-platform", "\"Android\"")
            if (headerKeys != null) {
                while (headerKeys.hasNext()) {
                    val k = headerKeys.next()
                    val v = headers.optString(k)
                    if (k.lowercase() == "body" || k.equals("Content-Type", ignoreCase = true)) {
                        continue
                    } else if (k.lowercase() !in hopByHop && v.isNotBlank()) {
                        builder.header(k, v)
                    }
                }
            }
            if (m == "POST" || m == "PUT" || m == "PATCH") {
                builder.method(m, bodyText.toRequestBody(contentType.toMediaTypeOrNull()))
            } else {
                builder.method(m, null)
            }
            client.newCall(builder.build()).execute().use { resp ->
                val raw = resp.body?.bytes() ?: ByteArray(0)
                val limit = minOf(raw.size, 4 * 1024 * 1024)
                val ct = resp.header("Content-Type") ?: ""
                val charsetName = Regex("charset=([^;\\s]+)", RegexOption.IGNORE_CASE)
                    .find(ct)?.groupValues?.get(1) ?: "utf-8"
                val cs = try {
                    java.nio.charset.Charset.forName(charsetName)
                } catch (_: Exception) {
                    Charsets.UTF_8
                }
                val text = String(raw, 0, limit, cs)
                JSONObject()
                    .put("ok", true)
                    .put("status", resp.code)
                    .put("contentType", ct)
                    .put("elapsedMs", (System.currentTimeMillis() - started).toInt())
                    .put("body", text)
                    .put("truncated", raw.size > limit)
                    .put("finalUrl", resp.request.url.toString())
            }
        } catch (e: Exception) {
            JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("elapsedMs", (System.currentTimeMillis() - started).toInt())
                .put("error", e.message ?: e.toString())
                .put("body", "")
        }

        // 命中人机验证页：交给内置真实 WebView 自动完成验证并重新取数；成功则直接替换结果
        if (looksLikeChallenge(result.optInt("status"), result.optString("contentType"), result.optString("body"))) {
            ShortFeedWebFetcher.fetch(url, m, headers)?.let { return it }
        }
        return result
    }
}
