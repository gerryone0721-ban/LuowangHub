package com.hghub.player.shortfeed

import android.content.Context

/**
 * 后台链接配置持久化：首次启动用 assets/web/links.json 模板初始化，之后以本机修改为准。
 * 遵循《短视频刷流模块 · 软件师交接规格》2.1 节数据契约。
 */
class ShortFeedConfigStore(private val context: Context) {

    companion object {
        private const val PREF_NAME = "shortfeed_config"
        private const val KEY_CONFIG = "config_json"
    }

    private val sp = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    fun getConfigJson(): String {
        val saved = sp.getString(KEY_CONFIG, null)
        if (!saved.isNullOrBlank()) return saved
        val seed = context.assets.open("web/links.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
        saveConfigJson(seed)
        return seed
    }

    fun saveConfigJson(json: String) {
        sp.edit().putString(KEY_CONFIG, json).apply()
    }
}
