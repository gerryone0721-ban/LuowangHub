package com.hghub.player.shortfeed

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** 短视频收藏持久化：按视频直链去重，保存在本机 SharedPreferences。 */
class ShortFeedFavoritesStore(private val context: Context) {

    companion object {
        private const val PREF_NAME = "shortfeed_favorites"
        private const val KEY_ITEMS = "favorites_json"
    }

    private val sp = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    fun getJson(): String = sp.getString(KEY_ITEMS, "[]") ?: "[]"

    fun getAll(): JSONArray = try {
        JSONArray(getJson())
    } catch (_: Exception) {
        JSONArray()
    }

    fun has(video: String): Boolean {
        if (video.isBlank()) return false
        val arr = getAll()
        for (i in 0 until arr.length()) {
            if (arr.optJSONObject(i)?.optString("video", "") == video) return true
        }
        return false
    }

    /** 返回切换后的收藏状态：true 表示已收藏。 */
    fun toggle(item: JSONObject): Boolean {
        val video = item.optString("video", "")
        if (video.isBlank()) return false
        val arr = getAll()
        val kept = JSONArray()
        var existed = false
        for (i in 0 until arr.length()) {
            val row = arr.optJSONObject(i) ?: continue
            if (row.optString("video", "") == video) {
                existed = true
                continue
            }
            kept.put(row)
        }
        if (!existed) {
            kept.put(JSONObject()
                .put("video", video)
                .put("title", item.optString("title", ""))
                .put("cover", item.optString("cover", ""))
                .put("source", item.optString("source", ""))
                .put("addedAt", System.currentTimeMillis()))
        }
        sp.edit().putString(KEY_ITEMS, kept.toString()).apply()
        return !existed
    }

    fun remove(video: String) {
        val arr = getAll()
        val kept = JSONArray()
        for (i in 0 until arr.length()) {
            val row = arr.optJSONObject(i) ?: continue
            if (row.optString("video", "") != video) kept.put(row)
        }
        sp.edit().putString(KEY_ITEMS, kept.toString()).apply()
    }

    fun count(): Int = getAll().length()
}
