// SPDX-License-Identifier: GPL-3.0-only
package com.duanjuya.core

/** 纯 Kotlin 实现的 SM3 摘要（GB/T 32905-2016），避免在 Android 上引入 BouncyCastle。 */
internal fun sm3Digest(data: ByteArray): ByteArray {
    val iv = intArrayOf(
        0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600.toInt(),
        0xa96f30bc.toInt(), 0x163138aa, 0xe38dee4d.toInt(), 0xb0fb0e4e.toInt(),
    )
    // 填充：0x80，若干 0，最后 8 字节为大端比特长度
    val bitLength = data.size.toLong() * 8
    val padLength = ((56 - (data.size + 1) % 64) + 64) % 64
    val total = data.size + 1 + padLength + 8
    val message = ByteArray(total)
    data.copyInto(message, 0)
    message[data.size] = 0x80.toByte()
    for (i in 0 until 8) {
        message[total - 8 + i] = (bitLength ushr (56 - 8 * i)).toByte()
    }

    val v = iv.copyOf()
    val w = IntArray(68)
    val w1 = IntArray(64)
    var offset = 0
    while (offset < total) {
        for (j in 0 until 16) {
            val p = offset + j * 4
            w[j] = ((message[p].toInt() and 0xFF) shl 24) or
                ((message[p + 1].toInt() and 0xFF) shl 16) or
                ((message[p + 2].toInt() and 0xFF) shl 8) or
                (message[p + 3].toInt() and 0xFF)
        }
        for (j in 16 until 68) {
            val x = w[j - 16] xor w[j - 9] xor rotl(w[j - 3], 15)
            w[j] = p1(x) xor rotl(w[j - 13], 7) xor w[j - 6]
        }
        for (j in 0 until 64) w1[j] = w[j] xor w[j + 4]

        var a = v[0]
        var b = v[1]
        var c = v[2]
        var d = v[3]
        var e = v[4]
        var f = v[5]
        var g = v[6]
        var h = v[7]
        for (j in 0 until 64) {
            val tj = if (j < 16) 0x79cc4519 else 0x7a879d8a
            val ss1 = rotl(rotl(a, 12) + e + rotl(tj, j), 7)
            val ss2 = ss1 xor rotl(a, 12)
            val ff = if (j < 16) a xor b xor c else (a and b) or (a and c) or (b and c)
            val gg = if (j < 16) e xor f xor g else (e and f) or (e.inv() and g)
            val tt1 = ff + d + ss2 + w1[j]
            val tt2 = gg + h + ss1 + w[j]
            d = c
            c = rotl(b, 9)
            b = a
            a = tt1
            h = g
            g = rotl(f, 19)
            f = e
            e = p0(tt2)
        }
        v[0] = v[0] xor a
        v[1] = v[1] xor b
        v[2] = v[2] xor c
        v[3] = v[3] xor d
        v[4] = v[4] xor e
        v[5] = v[5] xor f
        v[6] = v[6] xor g
        v[7] = v[7] xor h
        offset += 64
    }
    val out = ByteArray(32)
    for (i in 0 until 8) {
        out[i * 4] = (v[i] ushr 24).toByte()
        out[i * 4 + 1] = (v[i] ushr 16).toByte()
        out[i * 4 + 2] = (v[i] ushr 8).toByte()
        out[i * 4 + 3] = v[i].toByte()
    }
    return out
}

private fun rotl(x: Int, n: Int): Int {
    val s = n and 31
    return if (s == 0) x else (x shl s) or (x ushr (32 - s))
}

private fun p0(x: Int): Int = x xor rotl(x, 9) xor rotl(x, 17)

private fun p1(x: Int): Int = x xor rotl(x, 15) xor rotl(x, 23)
