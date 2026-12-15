package com.fieldline.camera

import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Handler
import android.view.Surface
import java.util.ArrayDeque

/** Some HALs reserve the fast stream for a recorder. Decode that stream to the
 * same full-size OES texture used by preview and analysis. All calls use the codec looper. */
internal class LiveDecoder(format: MediaFormat, private val fps: Int, surface: Surface,
                          handler: Handler, private val failure: (String) -> Unit) : AutoCloseable {
    private val codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    private val inputs = ArrayDeque<Int>()
    private val units = ArrayDeque<AccessUnit>()
    private var failed = false
    private var closed = false

    init {
        try {
            codec.setCallback(object : MediaCodec.Callback() {
                override fun onInputBufferAvailable(c: MediaCodec,index: Int) {
                    if (closed || failed) return
                    inputs.addLast(index)
                    feed()
                }
                override fun onOutputBufferAvailable(c: MediaCodec,index: Int,info: MediaCodec.BufferInfo) {
                    if (closed || failed) return
                    try {
                        if (info.size > 0) c.releaseOutputBuffer(index,info.presentationTimeUs*1000L)
                        else c.releaseOutputBuffer(index,false)
                    } catch (e: Exception) { fail(e.message ?: "Live decoder output failed") }
                }
                override fun onOutputFormatChanged(c: MediaCodec,next: MediaFormat) {}
                override fun onError(c: MediaCodec,e: MediaCodec.CodecException) { fail(e.diagnosticInfo) }
            },handler)
            val input = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC,
                format.getInteger(MediaFormat.KEY_WIDTH),format.getInteger(MediaFormat.KEY_HEIGHT))
            for (key in listOf("csd-0","csd-1")) format.getByteBuffer(key)?.let { input.setByteBuffer(key,it.duplicate()) }
            input.setFloat(MediaFormat.KEY_OPERATING_RATE,fps.toFloat())
            codec.configure(input,surface,null,0)
            codec.start()
        } catch (e: Exception) { close(); throw e }
    }

    fun offer(unit: AccessUnit) {
        if (failed || closed) return
        if (units.size >= fps/4) return fail("Live decoder backlog")
        units.addLast(unit)
        feed()
    }

    private fun feed() {
        try {
            while (inputs.isNotEmpty() && units.isNotEmpty()) {
                val index = inputs.removeFirst()
                val unit = units.removeFirst()
                requireNotNull(codec.getInputBuffer(index)).apply { clear(); put(unit.bytes) }
                codec.queueInputBuffer(index,0,unit.bytes.size,unit.ptsUs,0)
            }
        } catch (e: Exception) { fail(e.message ?: "Live decoder input failed") }
    }

    private fun fail(message: String) {
        if (!failed && !closed) { failed = true; failure(message) }
    }

    override fun close() {
        closed = true
        codec.release()
    }
}
