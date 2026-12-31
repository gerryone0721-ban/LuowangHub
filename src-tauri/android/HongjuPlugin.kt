package com.hghub.player

import android.app.Activity
import androidx.annotation.Keep
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.luowang.hongju.HongjuRelay
import com.luowang.hongju.HongjuService
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * 底部「红剧」栏目的安卓原生支撑：复用与桌面端相同的 HongjuService（红果短剧接口），
 * 并提供本机 HTTP Range 中继把解密后的 MP4 交给 WebView <video> 播放。
 */
@TauriPlugin
@Keep
class HongjuPlugin(private val activity: Activity) : Plugin(activity) {
    private val io = Executors.newCachedThreadPool()
    private val service: HongjuService by lazy {
        HongjuService(File(activity.filesDir, "hongju_account.json"))
    }
    private val relayLock = Any()

    @Volatile
    private var relay: HongjuRelay? = null

    private fun ensureRelay(): HongjuRelay {
        relay?.let { return it }
        synchronized(relayLock) {
            relay?.let { return it }
            val created = HongjuRelay(service)
            created.start()
            relay = created
            return created
        }
    }

    /** 统一业务入口：action + JSON 参数，返回与桌面服务相同的 {ok,data|error} 结构。 */
    @Command
    fun api(invoke: Invoke) {
        val args = invoke.getArgs()
        val action = args.optString("action", "")
        val payloadText = args.optString("payload", "{}")
        io.execute {
            try {
                val payload =
                    if (payloadText.isBlank()) {
                        JSONObject()
                    } else {
                        runCatching { JSONObject(payloadText) }.getOrElse { JSONObject() }
                    }
                val raw = service.handle(action, payload)
                invoke.resolve(JSObject(raw))
            } catch (error: Throwable) {
                invoke.reject(error.message ?: "红剧服务异常")
            }
        }
    }

    /** 视频中继前缀；前端拼接剧集编号作为 <video src>。 */
    @Command
    fun videoBase(invoke: Invoke) {
        io.execute {
            try {
                val base = ensureRelay().baseUrl
                invoke.resolve(JSObject().put("base", base))
            } catch (error: Throwable) {
                invoke.reject(error.message ?: "红剧视频中继不可用")
            }
        }
    }
}
