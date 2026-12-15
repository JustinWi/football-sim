package com.fieldline.camera

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch

internal data class EncodedWindow(val format: MediaFormat, val frames: List<AccessUnit>)

/** The camera targets this recording surface directly. Only compressed access units enter the ring. */
internal class ThrowEncoder(mode: Mode, liveSurface: Surface?, onFailure: (String) -> Unit) : AutoCloseable {
    private val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    private val thread = HandlerThread("Throw encoder").apply { start() }
    private val handler = Handler(thread.looper)
    private val ring = EncodedRing()
    private var live: LiveDecoder? = null
    @Volatile private var format: MediaFormat? = null
    @Volatile private var closed = false
    private var input: Surface? = null
    val surface: Surface get() = requireNotNull(input)

    init {
        try {
            codec.setCallback(object : MediaCodec.Callback() {
                override fun onInputBufferAvailable(c: MediaCodec, index: Int) {}
                override fun onOutputFormatChanged(c: MediaCodec, next: MediaFormat) {
                    if (closed) return
                    format = next
                    if (liveSurface != null && live == null) {
                        try { live = LiveDecoder(next,mode.fps,liveSurface,handler,onFailure) }
                        catch (e: Exception) { onFailure(e.message ?: "Live decoder unavailable") }
                    }
                }
                override fun onError(c: MediaCodec, e: MediaCodec.CodecException) {
                    if (!closed) onFailure(e.diagnosticInfo)
                }
                override fun onOutputBufferAvailable(c: MediaCodec, index: Int, info: MediaCodec.BufferInfo) {
                    if (closed) return
                    try {
                        if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                            val output = requireNotNull(c.getOutputBuffer(index))
                            output.position(info.offset)
                            output.limit(info.offset+info.size)
                            val bytes = ByteArray(info.size)
                            output.get(bytes)
                            val unit = AccessUnit(info.presentationTimeUs,info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0,bytes)
                            if (mode.replay) ring.add(unit)
                            live?.offer(unit)
                        }
                        c.releaseOutputBuffer(index,false)
                    } catch (e: Exception) { if (!closed) onFailure(e.message ?: "Encoder output failed") }
                }
            },handler)
            val settings = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC,mode.width,mode.height)
            settings.setInteger(MediaFormat.KEY_COLOR_FORMAT,MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            settings.setInteger(MediaFormat.KEY_BIT_RATE, (mode.width.toLong()*mode.height*mode.fps/8).coerceIn(8_000_000L,64_000_000L).toInt())
            settings.setInteger(MediaFormat.KEY_FRAME_RATE,mode.fps)
            settings.setInteger(MediaFormat.KEY_MAX_B_FRAMES,0)
            settings.setFloat(MediaFormat.KEY_I_FRAME_INTERVAL,.25f)
            codec.configure(settings,null,null,MediaCodec.CONFIGURE_FLAG_ENCODE)
            input = codec.createInputSurface()
            codec.start()
        } catch (e: Exception) { close(); throw e }
    }
    fun measuredFps() = ring.recentFps()

    fun clockShiftUs(previewUs: List<Long>, sleepUs: Long): Long? {
        val sensorMatches = ring.matches(previewUs,0)
        val monoMatches = if (sleepUs > 100) ring.matches(previewUs,sleepUs) else 0
        return when {
            monoMatches > sensorMatches -> sleepUs
            sensorMatches > 0 -> 0L
            else -> null
        }
    }
    fun window(startUs: Long, endUs: Long): EncodedWindow? {
        val source = format ?: return null
        val frames = ring.window(startUs,endUs)
        if (frames.isEmpty()) return null
        val decoder = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC,
            source.getInteger(MediaFormat.KEY_WIDTH),source.getInteger(MediaFormat.KEY_HEIGHT))
        for (key in listOf("csd-0","csd-1")) source.getByteBuffer(key)?.let { buffer ->
            decoder.setByteBuffer(key,ByteBuffer.wrap(ByteArray(buffer.remaining()).also { buffer.duplicate().get(it) }))
        }
        decoder.setInteger(MediaFormat.KEY_COLOR_FORMAT,MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        decoder.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE,frames.maxOf { it.bytes.size })
        return EncodedWindow(decoder,frames)
    }
    override fun close() {
        closed = true
        val done = CountDownLatch(1)
        handler.post {
            try { live?.close() } finally {
                try { codec.release() } finally {
                    input?.release()
                    done.countDown()
                    thread.quitSafely()
                }
            }
        }
        done.await()
    }
}
