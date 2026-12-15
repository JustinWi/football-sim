package com.fieldline.camera

import android.graphics.ImageFormat
import android.media.Image
import android.media.MediaCodec
import android.media.MediaFormat
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.roundToInt

/** Convert only the sampled pixels. Decoder images may have crop, padding and interleaved chroma. */
private class AnalysisPixels(val width: Int, val height: Int, private val orientation: FrameOrientation) {
    val rgba = ByteArray(width*height*4)
    private val yIndex = IntArray(width*height)
    private val uIndex = IntArray(width*height)
    private val vIndex = IntArray(width*height)
    private var layout = intArrayOf()

    fun read(image: Image, format: MediaFormat) {
        require(image.format == ImageFormat.YUV_420_888)
        val crop = image.cropRect
        val (yp,up,vp) = image.planes
        val yb = yp.buffer; val ub = up.buffer; val vb = vp.buffer
        val ys = yp.rowStride; val us = up.rowStride; val vs = vp.rowStride
        val yStep = yp.pixelStride; val uStep = up.pixelStride; val vStep = vp.pixelStride
        val yo = yb.position(); val uo = ub.position(); val vo = vb.position()
        val next = intArrayOf(crop.left,crop.top,crop.width(),crop.height(),ys,us,vs,yStep,uStep,vStep)
        if (!next.contentEquals(layout)) {
            layout = next
            for (i in yIndex.indices) {
                val u = (i%width+.5)/width; val v = (i/width+.5)/height
                val x = crop.left+(orientation.sensorX(u,v)*crop.width()).toInt()
                val y = crop.top+(orientation.sensorY(u,v)*crop.height()).toInt()
                yIndex[i] = y*ys+x*yStep
                uIndex[i] = y/2*us+x/2*uStep
                vIndex[i] = y/2*vs+x/2*vStep
                rgba[4*i+3] = -1
            }
        }
        val full = format.getInteger(MediaFormat.KEY_COLOR_RANGE,0) == MediaFormat.COLOR_RANGE_FULL
        val hd = format.getInteger(MediaFormat.KEY_COLOR_STANDARD,0) == MediaFormat.COLOR_STANDARD_BT709
        val kr = if (hd) .2126 else .299
        val kb = if (hd) .0722 else .114
        val kg = 1-kr-kb
        val yScale = if (full) 256 else (256*255.0/219).roundToInt()
        val cScale = if (full) 256.0 else 256*255.0/224
        val rv = (2*(1-kr)*cScale).roundToInt()
        val bu = (2*(1-kb)*cScale).roundToInt()
        val gv = (2*(1-kr)*kr/kg*cScale).roundToInt()
        val gu = (2*(1-kb)*kb/kg*cScale).roundToInt()
        val yOffset = if (full) 0 else 16
        for (i in yIndex.indices) {
            val luma = ((yb.get(yo+yIndex[i]).toInt() and 255)-yOffset)*yScale+128
            val u = (ub.get(uo+uIndex[i]).toInt() and 255)-128
            val v = (vb.get(vo+vIndex[i]).toInt() and 255)-128
            rgba[4*i] = ((luma+rv*v) shr 8).coerceIn(0,255).toByte()
            rgba[4*i+1] = ((luma-gu*u-gv*v) shr 8).coerceIn(0,255).toByte()
            rgba[4*i+2] = ((luma+bu*u) shr 8).coerceIn(0,255).toByte()
        }
    }
}

internal data class ThrowRequest(val id: Int, val anchor: Double, val firstSeen: Double, val live: List<Sample>,
    val config: JSONObject, val change: Double?)

/** Runs on a worker, using the throw's frozen calibration and the preview's sensor-to-JS clock. */
internal fun decodeThrow(window: EncodedWindow, request: ThrowRequest, offsetMs: Double,
                         orientation: FrameOrientation, w: Int, h: Int, currentSession: () -> Boolean): JSONObject? {
    val detector = Detector(w,h,request.config)
    val pixels = AnalysisPixels(w,h,orientation)
    val track = mutableListOf<Sample>()
    val candidates = mutableListOf<Candidate>()
    val firstSeen = request.firstSeen
    var firstUs = 0L
    var lastUs = 0L
    var count = 0
    val decoder = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    try {
        decoder.configure(window.format,null,null,0)
        decoder.start()
        val info = MediaCodec.BufferInfo()
        var next = 0
        var lastProgress = SystemClock.elapsedRealtime()
        while (!Thread.currentThread().isInterrupted) {
            if (!currentSession()) return null
            if (next <= window.frames.size) {
                val input = decoder.dequeueInputBuffer(0)
                if (input >= 0) {
                    if (next == window.frames.size) decoder.queueInputBuffer(input,0,0,0,MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                    else {
                        val unit = window.frames[next]
                        requireNotNull(decoder.getInputBuffer(input)).apply { clear(); put(unit.bytes) }
                        decoder.queueInputBuffer(input,0,unit.bytes.size,unit.ptsUs,0)
                    }
                    next++
                    lastProgress = SystemClock.elapsedRealtime()
                }
            }
            val index = decoder.dequeueOutputBuffer(info,2000)
            if (index < 0) {
                if (SystemClock.elapsedRealtime()-lastProgress > 3000) return null
                continue
            }
            lastProgress = SystemClock.elapsedRealtime()
            try {
                if (info.size > 0) {
                    val pts = info.presentationTimeUs
                    val time = pts/1000.0+offsetMs
                    requireNotNull(decoder.getOutputImage(index)).use { pixels.read(it,decoder.getOutputFormat(index)) }
                    // Measure decoded pictures around this impact, independent of the requested rate.
                    if (time >= request.anchor-150) {
                        if (count == 0) firstUs = pts
                        if (count == 0 || pts > lastUs) { count++; lastUs = pts }
                    }
                    val guide = request.live.minByOrNull { abs(it.time-time) }!!
                    val nearLive = abs(guide.time-time) <= 15
                    val prior = if (nearLive) guide.p else track.lastOrNull()?.takeIf { time-it.time < 40 }?.p
                    candidates.clear()
                    val ball = detector.detect(pixels.rgba,prior,false,candidates)
                    if (ball != null && time < request.anchor &&
                        (request.change == null || time >= request.change+400) &&
                        (!nearLive || ball.centroid.distance(guide.p) < .15)) {
                        val previous = track.lastOrNull()
                        if (previous != null && (time-previous.time > 40 || previous.p.distance(ball.point) > .35)) track.clear()
                        track.add(Sample(ball.point,time,ball.area,ball.xyz,ball.centroid))
                    }
                }
            } finally { decoder.releaseOutputBuffer(index,false) }
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
    } finally { decoder.release() }
    if (Thread.currentThread().isInterrupted || count < 12 || lastUs <= firstUs ||
        track.size < 2 || request.anchor-track.last().time > 40) return null
    val fps = (count-1)*1_000_000.0/(lastUs-firstUs)
    if (fps < 200) return null
    // A ring can include an earlier throw. Require a spatial/temporal match to this live hit.
    if (track.none { sample -> request.live.any {
            abs(it.time-sample.time) <= 35 && it.p.distance(sample.p) < .15
        } }) return null
    return obj("id" to request.id,"fps" to fps,"track" to JSONArray(track.map { it.json() }),
        "firstSeen" to minOf(firstSeen, track.first().time))
}
