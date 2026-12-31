// 红剧 PC 端伴生服务：本地 HTTP 接口（127.0.0.1），供罗网Hub 桌面端调用。
package com.luowang.hongju

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.util.concurrent.Executors
import org.json.JSONObject

private const val VERSION = "1.0.0"

private fun query(exchange: HttpExchange, key: String, default: String = ""): String =
    exchange.requestURI.rawQuery
        ?.split("&")
        ?.firstOrNull { it.startsWith("$key=") }
        ?.removePrefix("$key=")
        ?.let { URLDecoder.decode(it, "UTF-8") }
        ?: default

private fun sendJson(exchange: HttpExchange, text: String, status: Int = 200) {
    val bytes = text.toByteArray(Charsets.UTF_8)
    exchange.responseHeaders.set("Content-Type", "application/json; charset=utf-8")
    exchange.responseHeaders.set("Cache-Control", "no-store")
    exchange.sendResponseHeaders(status, bytes.size.toLong())
    exchange.responseBody.use { it.write(bytes) }
}

private fun errorJson(message: String) = JSONObject().put("ok", false).put("error", message).toString()

private fun serveVideo(exchange: HttpExchange, service: HongjuService) {
    try {
        val id = query(exchange, "id")
        if (!id.matches(Regex("[0-9]{1,30}"))) {
            exchange.responseHeaders.set("Content-Type", "text/plain; charset=utf-8")
            val bytes = "剧集编号无效".toByteArray(Charsets.UTF_8)
            exchange.sendResponseHeaders(400, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
            return
        }
        val total = service.videoTotal(id)
        if (total <= 0) throw IOException("视频内容为空")
        var start = 0L
        var end = total - 1
        var partial = false
        val range = exchange.requestHeaders.getFirst("Range")
        if (!range.isNullOrBlank() && range.startsWith("bytes=")) {
            val spec = range.removePrefix("bytes=").substringBefore(',')
            val parts = spec.split("-")
            if (parts[0].isBlank() && parts.size > 1) {
                // 后缀区间：bytes=-N
                val suffix = parts[1].toLongOrNull() ?: 0L
                if (suffix > 0) start = maxOf(0L, total - suffix)
            } else {
                start = parts[0].toLongOrNull() ?: 0L
                if (parts.size > 1 && parts[1].isNotBlank()) end = parts[1].toLongOrNull() ?: end
            }
            partial = true
        }
        if (start < 0 || start >= total || end < start) {
            exchange.responseHeaders.set("Content-Range", "bytes */$total")
            exchange.sendResponseHeaders(416, -1)
            exchange.close()
            return
        }
        end = minOf(end, total - 1)
        val length = end - start + 1
        exchange.responseHeaders.set("Content-Type", "video/mp4")
        exchange.responseHeaders.set("Accept-Ranges", "bytes")
        exchange.responseHeaders.set("Cache-Control", "no-store")
        if (partial) exchange.responseHeaders.set("Content-Range", "bytes $start-$end/$total")
        exchange.sendResponseHeaders(if (partial) 206 else 200, length)
        exchange.responseBody.use { out -> streamRange(out, service, id, start, length) }
    } catch (error: Exception) {
        System.err.println("[hongju] video ${exchange.requestURI}: ${error.message}")
        try {
            exchange.responseHeaders.remove("Content-Range")
            val bytes = (error.message ?: "视频加载失败").toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.set("Content-Type", "text/plain; charset=utf-8")
            exchange.sendResponseHeaders(500, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        } catch (_: Exception) {
        }
    } finally {
        exchange.close()
    }
}

private fun streamRange(out: OutputStream, service: HongjuService, id: String, start: Long, length: Long) {
    var position = start
    var remaining = length
    val chunk = 512 * 1024
    while (remaining > 0) {
        val want = minOf(chunk.toLong(), remaining).toInt()
        val bytes = service.readVideo(id, position, want)
        if (bytes.isEmpty()) break
        out.write(bytes)
        out.flush()
        position += bytes.size
        remaining -= bytes.size
    }
}

private fun handleApi(exchange: HttpExchange, service: HongjuService) {
    try {
        val body = exchange.requestBody.readBytes().toString(Charsets.UTF_8).trim()
        val req = if (body.isEmpty()) JSONObject() else runCatching { JSONObject(body) }.getOrElse {
            sendJson(exchange, errorJson("请求体不是合法 JSON"))
            exchange.close()
            return
        }
        val action = req.optString("action")
        if (action.isBlank()) {
            sendJson(exchange, errorJson("缺少 action"))
            exchange.close()
            return
        }
        // 去掉协议字段，剩余字段作为业务参数
        val args = JSONObject(req.toString())
        args.remove("action")
        val result = service.handle(action, args)
        sendJson(exchange, result)
    } catch (error: Exception) {
        try {
            sendJson(exchange, errorJson(error.message ?: "服务异常"))
        } catch (_: Exception) {
        }
    } finally {
        exchange.close()
    }
}

fun main(args: Array<String>) {
    var port = 8797
    var statePath = ""
    var i = 0
    while (i < args.size) {
        when (args[i]) {
            "--port" -> args.getOrNull(i + 1)?.toIntOrNull()?.let { port = it }
            "--state" -> args.getOrNull(i + 1)?.let { statePath = it }
        }
        i++
    }
    val stateFile =
        if (statePath.isNotBlank()) File(statePath)
        else File(File(System.getProperty("user.home"), ".luowanghub"), "hongju_account.json")
    val service = HongjuService(stateFile)
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", port), 0)
    server.createContext("/api/hj") { exchange -> handleApi(exchange, service) }
    server.createContext("/video") { exchange -> serveVideo(exchange, service) }
    server.createContext("/health") { exchange ->
        sendJson(exchange, JSONObject().put("ok", true).put("version", VERSION).toString())
        exchange.close()
    }
    server.executor =
        Executors.newFixedThreadPool(10) { runnable ->
            Thread(runnable, "hongju-worker").apply { isDaemon = true }
        }
    Runtime.getRuntime().addShutdownHook(
        Thread {
            runCatching { service.closeVideos() }
            runCatching { server.stop(0) }
        },
    )
    server.start()
    println("HONGJU_READY port=$port")
    System.out.flush()
    // 进程常驻
    java.util.concurrent.CountDownLatch(1).await()
}
