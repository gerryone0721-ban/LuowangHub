// SPDX-License-Identifier: GPL-3.0-only
package com.duanjuya.core

private const val B64_STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
private const val B64_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

private fun encodeBase64(bytes: ByteArray, table: String, pad: Boolean): String {
    val sb = StringBuilder((bytes.size * 4 + 2) / 3 + 2)
    var i = 0
    while (i + 2 < bytes.size) {
        val n = ((bytes[i].toInt() and 0xFF) shl 16) or
            ((bytes[i + 1].toInt() and 0xFF) shl 8) or
            (bytes[i + 2].toInt() and 0xFF)
        sb.append(table[(n ushr 18) and 63]).append(table[(n ushr 12) and 63])
            .append(table[(n ushr 6) and 63]).append(table[n and 63])
        i += 3
    }
    when (bytes.size - i) {
        1 -> {
            val n = (bytes[i].toInt() and 0xFF) shl 16
            sb.append(table[(n ushr 18) and 63]).append(table[(n ushr 12) and 63])
            if (pad) sb.append("==")
        }
        2 -> {
            val n = ((bytes[i].toInt() and 0xFF) shl 16) or ((bytes[i + 1].toInt() and 0xFF) shl 8)
            sb.append(table[(n ushr 18) and 63]).append(table[(n ushr 12) and 63]).append(table[(n ushr 6) and 63])
            if (pad) sb.append('=')
        }
    }
    return sb.toString()
}

/** 标准 Base64（带填充）；用纯 Kotlin 实现，避开 Android API 24 缺失的 java.util.Base64。 */
internal fun base64Encode(bytes: ByteArray): String = encodeBase64(bytes, B64_STD, true)

/** URL-safe Base64（无填充）。 */
internal fun base64UrlNoPad(bytes: ByteArray): String = encodeBase64(bytes, B64_URL, false)

/** 标准 Base64 解码，忽略空白与缺失的填充。 */
internal fun base64Decode(text: String): ByteArray {
    val clean = text.filterNot { it.isWhitespace() }
    val out = java.io.ByteArrayOutputStream(clean.length * 3 / 4 + 3)
    var acc = 0
    var bits = 0
    for (ch in clean) {
        if (ch == '=') break
        val v = when (ch) {
            in 'A'..'Z' -> ch - 'A'
            in 'a'..'z' -> ch - 'a' + 26
            in '0'..'9' -> ch - '0' + 52
            '+' -> 62
            '-' -> 62
            '/' -> 63
            '_' -> 63
            else -> throw IllegalArgumentException("Invalid Base64 character")
        }
        acc = (acc shl 6) or v
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out.write((acc ushr bits) and 0xFF)
        }
    }
    return out.toByteArray()
}
