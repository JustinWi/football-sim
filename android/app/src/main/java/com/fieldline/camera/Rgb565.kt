package com.fieldline.camera

import android.graphics.Bitmap
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

internal fun rgb565Jpeg(w: Int, h: Int, raw: ByteArray, quality: Int = 80): ByteArray {
    val bitmap = Bitmap.createBitmap(w,h,Bitmap.Config.RGB_565)
    try {
        val pixels = if (bitmap.rowBytes == w*2) raw else ByteArray(bitmap.rowBytes*h).also {
            for (y in 0 until h) raw.copyInto(it,y*bitmap.rowBytes,y*w*2,(y+1)*w*2)
        }
        bitmap.copyPixelsFromBuffer(ByteBuffer.wrap(pixels))
        return ByteArrayOutputStream().use {
            check(bitmap.compress(Bitmap.CompressFormat.JPEG,quality,it)); it.toByteArray()
        }
    } finally { bitmap.recycle() }
}
