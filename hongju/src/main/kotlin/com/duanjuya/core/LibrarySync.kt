// SPDX-License-Identifier: GPL-3.0-only
package com.duanjuya.core

// 手机与电视之间的局域网双向同步：快照信封、短期 HTTP 服务与客户端。
// 数据格式沿用 LibraryBackup，只在本机地址之间传输，不带平台账号凭据。

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

const val LIBRARY_SYNC_FORMAT = "duanjuya.library-sync"

/** One device's point-in-time library state. [backup] is a LibraryBackup JSON document. */
data class LibrarySyncEnvelope(
    val deviceId: String,
    val deviceName: String,
    val revision: Long,
    val backup: String,
) {
    fun json(): String =
        JSONObject()
            .put("format", LIBRARY_SYNC_FORMAT)
            .put("deviceId", deviceId)
            .put("deviceName", deviceName.take(60))
            .put("revision", revision)
            .put("backup", backup)
            .toString()

    companion object {
        private val deviceIdPattern = Regex("[0-9a-zA-Z-]{8,64}")
        private const val MAX_JSON = LibraryBackup.MAX_BYTES + 16 * 1024

        fun decode(value: String): LibrarySyncEnvelope {
            require(value.toByteArray(Charsets.UTF_8).size <= MAX_JSON) { "同步数据过大" }
            val json = JSONObject(value)
            require(json.getString("format") == LIBRARY_SYNC_FORMAT) { "同步格式不支持" }
            val id = json.getString("deviceId")
            require(deviceIdPattern.matches(id)) { "设备标识无效" }
            val revision = json.getLong("revision")
            require(revision in 0..Long.MAX_VALUE) { "同步版本无效" }
            val backup = json.getString("backup")
            require(backup.toByteArray(Charsets.UTF_8).size <= LibraryBackup.MAX_BYTES) { "备份过大" }
            // Validate the inner document before it reaches the live library.
            LibraryBackup.decode(backup)
            return LibrarySyncEnvelope(
                id,
                json.optString("deviceName").take(60),
                revision,
                backup,
            )
        }
    }
}

object LibrarySyncAddress {
    fun isLocal(value: String): Boolean =
        runCatching {
            val address = InetAddress.getByName(value)
            address.isSiteLocalAddress || address.isLoopbackAddress
        }.getOrDefault(false)

    /** Rejects public hosts, non-HTTP schemes and paths without a random token. */
    fun validate(raw: String): URI {
        val uri = URI(raw)
        require(uri.scheme == "http") { "仅支持局域网地址" }
        require(uri.userInfo == null && uri.query == null && uri.fragment == null) { "地址格式无效" }
        val host = uri.host.orEmpty()
        require(isLocal(host)) { "仅支持局域网地址" }
        require(uri.port in 1024..65535) { "端口无效" }
        require(uri.path.matches(Regex("/[0-9a-f]{32}"))) { "配对地址无效" }
        return uri
    }

    fun origin(raw: String): String {
        val uri = validate(raw)
        return "http://${uri.host}:${uri.port}"
    }
}

/**
 * Foreground LAN endpoint for one device. Exposes the local snapshot and accepts a peer's
 * snapshot; applying incoming data is always the caller's responsibility.
 */
class LibrarySyncServer(
    address: String,
    private val snapshot: () -> LibrarySyncEnvelope,
    private val onPush: (LibrarySyncEnvelope) -> Unit,
) : Closeable {
    private val stopped = AtomicBoolean(false)
    private val local =
        InetAddress.getByName(address).also {
            require(it.isLoopbackAddress || it.isSiteLocalAddress) { "仅绑定局域网地址" }
        }
    private val listener = ServerSocket(0, 4, local).apply { soTimeout = 250 }
    private val token =
        ByteArray(16).also { SecureRandom().nextBytes(it) }
            .joinToString("") { "%02x".format(it.toInt() and 255) }
    private val host = "${local.hostAddress}:${listener.localPort}"
    val url = "http://$host/$token"
    val port = listener.localPort

    private val worker =
        Thread({ serve() }, "duanjuya-library-sync").apply { isDaemon = true }

    init {
        worker.start()
    }

    override fun close() {
        if (!stopped.compareAndSet(false, true)) return
        runCatching { listener.close() }
    }

    private fun serve() {
        try {
            while (!stopped.get()) {
                val socket =
                    try {
                        listener.accept()
                    } catch (_: SocketTimeoutException) {
                        continue
                    } catch (_: Exception) {
                        break
                    }
                runCatching { socket.use { if (!stopped.get()) handle(it) } }
            }
        } catch (_: Exception) {
            /* Closing the listener ends the session. */
        }
    }

    private fun line(input: InputStream, max: Int): String {
        val out = ByteArrayOutputStream()
        while (out.size() < max) {
            val next = input.read()
            if (next < 0) throw java.io.EOFException()
            if (next == 10) return out.toString("US-ASCII").trimEnd('\r')
            out.write(next)
        }
        throw java.io.IOException("Header too large")
    }

    private fun handle(socket: Socket) {
        if (!socket.inetAddress.let { LibrarySyncAddress.isLocal(it.hostAddress) }) return
        socket.soTimeout = 3000
        val input = socket.getInputStream().buffered()
        val request = line(input, 1024).split(' ')
        if (request.size != 3) return
        val headers = mutableMapOf<String, String>()
        var total = 0
        while (true) {
            val row = line(input, 4096)
            total += row.length + 2
            if (total > 8192) return respond(socket, 431, "请求过大")
            if (row.isEmpty()) break
            val at = row.indexOf(':')
            if (at <= 0 || headers.put(row.substring(0, at).lowercase(Locale.ROOT), row.substring(at + 1).trim()) != null)
                return respond(socket, 400, "请求格式错误")
        }
        if (headers["host"] != host || request[1] != "/$token") return respond(socket, 404, "页面不存在")
        if (headers["sec-fetch-site"] == "cross-site" ||
            (headers["origin"] != null && headers["origin"] != "http://$host")
        ) return respond(socket, 403, "来源不匹配")
        if (request[0] == "GET") {
            val body =
                runCatching { snapshot().json() }
                    .getOrElse { return respond(socket, 503, "本机记录尚未就绪") }
            return respond(socket, 200, body, "application/json; charset=utf-8")
        }
        if (request[0] != "POST") return respond(socket, 405, "不支持的操作")
        if (headers["origin"] != "http://$host") return respond(socket, 403, "来源不匹配")
        if (headers.containsKey("transfer-encoding") ||
            headers["content-type"]?.substringBefore(';') != "application/json"
        ) return respond(socket, 400, "同步数据格式无效")
        val length =
            headers["content-length"]?.toIntOrNull()
                ?.takeIf { it in 2..(LibraryBackup.MAX_BYTES + 16 * 1024) }
                ?: return respond(socket, 413, "同步数据过大")
        val bytes = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val count = input.read(bytes, offset, minOf(8192, length - offset))
            if (count < 0) return
            offset += count
        }
        val incoming =
            runCatching { LibrarySyncEnvelope.decode(bytes.toString(Charsets.UTF_8)) }
                .getOrNull() ?: return respond(socket, 400, "同步数据无效")
        respond(socket, 200, "ok")
        onPush(incoming)
    }

    private fun respond(
        socket: Socket,
        code: Int,
        message: String,
        type: String = "text/plain; charset=utf-8",
    ) {
        val body = message.toByteArray(Charsets.UTF_8)
        val header =
            "HTTP/1.1 $code Response\r\nContent-Type: $type\r\nContent-Length: ${body.size}\r\n" +
                "Connection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n" +
                "X-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n\r\n"
        socket.getOutputStream().apply {
            write(header.toByteArray(Charsets.US_ASCII))
            write(body)
            flush()
        }
    }
}

/** Bounded client: only talks to LAN addresses carrying a paired token. */
class LibrarySyncClient(private val http: OkHttpClient) {
    fun fetch(url: String): LibrarySyncEnvelope {
        val uri = LibrarySyncAddress.validate(url)
        val request =
            Request.Builder()
                .url(url)
                .header("Origin", "http://${uri.host}:${uri.port}")
                .get()
                .build()
        return http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw java.io.IOException("同步读取失败（${response.code}）")
            val body = response.body ?: throw java.io.IOException("同步响应为空")
            val text = body.string()
            LibrarySyncEnvelope.decode(text)
        }
    }

    fun push(url: String, envelope: LibrarySyncEnvelope): Boolean {
        val uri = LibrarySyncAddress.validate(url)
        val body = envelope.json().toByteArray(Charsets.UTF_8)
        require(body.size <= LibraryBackup.MAX_BYTES + 16 * 1024) { "同步数据过大" }
        val request =
            Request.Builder()
                .url(url)
                .header("Origin", "http://${uri.host}:${uri.port}")
                .post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
        return http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw java.io.IOException("同步发送失败（${response.code}）")
            true
        }
    }
}
