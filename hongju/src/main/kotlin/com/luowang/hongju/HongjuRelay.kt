// 安卓端本地视频中继：API 24 没有 com.sun.net.httpserver，
// 用 ServerSocket 实现最小可用的 HTTP/1.1 Range 服务，供 WebView <video> 播放解密后的 MP4。
package com.luowang.hongju

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class HongjuRelay(private val service: HongjuService) {
    private val workers: ExecutorService =
        Executors.newCachedThreadPool { runnable ->
            Thread(runnable, "hongju-relay-" + counter.incrementAndGet()).apply { isDaemon = true }
        }
    private val server = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))

    val port: Int get() = server.localPort
    val baseUrl: String get() = "http://127.0.0.1:$port/video?id="

    @Volatile private var closed = false

    fun start() {
        workers.execute {
            while (!closed) {
                val socket =
                    try {
                        server.accept()
                    } catch (_: IOException) {
                        if (closed) return@execute
                        continue
                    }
                workers.execute {
                    try {
                        handle(socket)
                    } catch (_: Exception) {
                    } finally {
                        runCatching { socket.close() }
                    }
                }
            }
        }
    }

    fun close() {
        closed = true
        runCatching { server.close() }
        workers.shutdownNow()
        runCatching { service.closeVideos() }
    }

    private fun handle(socket: Socket) {
        socket.soTimeout = 20_000
        val input = BufferedInputStream(socket.getInputStream())
        val out = socket.getOutputStream()
        val requestLine = readLine(input) ?: return
        val parts = requestLine.split(" ")
        if (parts.size < 2) {
            respondText(out, 400, "Bad Request")
            return
        }
        val method = parts[0].uppercase()
        val target = parts[1]
        val headers = HashMap<String, String>()
        while (true) {
            val line = readLine(input) ?: break
            if (line.isEmpty()) break
            val index = line.indexOf(':')
            if (index > 0) headers[line.substring(0, index).trim().lowercase()] = line.substring(index + 1).trim()
        }
        if (method != "GET" && method != "HEAD") {
            respondText(out, 405, "Method Not Allowed")
            return
        }
        val path = target.substringBefore('?')
        val query = target.substringAfter('?', "")
        if (path == "/health") {
            respondText(out, 200, "{\"ok\":true}")
            return
        }
        if (path != "/video") {
            respondText(out, 404, "Not Found")
            return
        }
        val rawId =
            query.split('&').firstOrNull { it.startsWith("id=") }?.removePrefix("id=") ?: ""
        val id = runCatching { URLDecoder.decode(rawId, "UTF-8") }.getOrDefault(rawId)
        if (!id.matches(Regex("[0-9]{1,30}"))) {
            respondText(out, 400, "Invalid episode id")
            return
        }
        serveVideo(out, id, headers["range"], method == "HEAD")
    }

    private fun serveVideo(out: OutputStream, id: String, rangeHeader: String?, headOnly: Boolean) {
        val total: Long
        try {
            total = service.videoTotal(id)
        } catch (error: Exception) {
            respondText(out, 502, error.message ?: "视频解析失败")
            return
        }
        if (total <= 0) {
            respondText(out, 404, "视频内容为空")
            return
        }
        var start = 0L
        var end = total - 1
        var partial = false
        if (!rangeHeader.isNullOrBlank() && rangeHeader.startsWith("bytes=")) {
            val spec = rangeHeader.removePrefix("bytes=").substringBefore(',')
            val bounds = spec.split('-')
            if (bounds[0].isBlank() && bounds.size > 1) {
                val suffix = bounds[1].toLongOrNull() ?: 0L
                if (suffix > 0) start = maxOf(0L, total - suffix)
            } else {
                start = bounds[0].toLongOrNull() ?: 0L
                if (bounds.size > 1 && bounds[1].isNotBlank()) end = bounds[1].toLongOrNull() ?: end
            }
            partial = true
        }
        if (start < 0 || start >= total || end < start) {
            val header =
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$total\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            out.write(header.toByteArray(Charsets.ISO_8859_1))
            out.flush()
            return
        }
        end = minOf(end, total - 1)
        val length = end - start + 1
        val builder = StringBuilder()
        builder.append(if (partial) "HTTP/1.1 206 Partial Content\r\n" else "HTTP/1.1 200 OK\r\n")
        builder.append("Content-Type: video/mp4\r\n")
        builder.append("Accept-Ranges: bytes\r\n")
        builder.append("Cache-Control: no-store\r\n")
        builder.append("Connection: close\r\n")
        if (partial) builder.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n")
        builder.append("Content-Length: ").append(length).append("\r\n\r\n")
        out.write(builder.toString().toByteArray(Charsets.ISO_8859_1))
        out.flush()
        if (headOnly) return
        var position = start
        var remaining = length
        val chunk = 512 * 1024
        while (remaining > 0 && !closed) {
            val want = minOf(chunk.toLong(), remaining).toInt()
            val bytes =
                try {
                    service.readVideo(id, position, want)
                } catch (_: Exception) {
                    break
                }
            if (bytes.isEmpty()) break
            out.write(bytes)
            out.flush()
            position += bytes.size
            remaining -= bytes.size
        }
    }

    private fun respondText(out: OutputStream, status: Int, text: String) {
        val body = text.toByteArray(Charsets.UTF_8)
        val header =
            "HTTP/1.1 $status ${reason(status)}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        out.write(header.toByteArray(Charsets.ISO_8859_1))
        out.write(body)
        out.flush()
    }

    private fun reason(status: Int): String =
        when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            416 -> "Range Not Satisfiable"
            502 -> "Bad Gateway"
            else -> "Error"
        }

    private fun readLine(input: InputStream): String? {
        val buffer = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) return if (buffer.size() == 0) null else buffer.toString("ISO-8859-1")
            if (b == '\n'.code) return buffer.toString("ISO-8859-1").removeSuffix("\r")
            buffer.write(b)
            if (buffer.size() > 8192) return buffer.toString("ISO-8859-1")
        }
    }

    private companion object {
        val counter = AtomicInteger(0)
    }
}
