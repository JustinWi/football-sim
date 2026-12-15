package com.fieldline.camera

import android.graphics.Bitmap
import java.util.concurrent.Semaphore
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.util.ArrayDeque
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/** Capture-thread ring. Frozen windows share a disk archive, including overlapping hit/missed taps. */
internal class FrameStore(private val file: File, private val report: (String) -> Unit) : Closeable {
    private data class Frame(val id: Long, val time: Double, val w: Int, val h: Int,
                             val rgb565: ByteArray, val candidates: List<Candidate>)
    private data class Saved(val offset: Long, val w: Int, val h: Int, val metaSize: Int)
    private val ring = ArrayDeque<Frame>()
    private val pool = ArrayDeque<ByteArray>()
    private val saved = ConcurrentHashMap<Long, CompletableFuture<Saved>>()
    private val writer = Executors.newSingleThreadExecutor()
    private val writeSlots = Semaphore(512)
    private val archive = RandomAccessFile(file,"rw")
    private var until = Double.NEGATIVE_INFINITY
    private var id = 0L
    private var storageFailed = false
    private fun recycle(frame: Frame) {
        // A queued write may still own the pixels. In that case let GC reclaim them after the write.
        if (saved[frame.id]?.isDone != false && pool.size < 4) pool.add(frame.rgb565)
    }
    fun reset() { ring.clear(); pool.clear(); until = Double.NEGATIVE_INFINITY }
    fun add(time: Double, w: Int, h: Int, rgba: ByteArray, candidates: List<Candidate>): Long {
        while (ring.isNotEmpty() && (time-ring.first.time > 2100 || ring.size >= 512)) recycle(ring.removeFirst())
        val size = w*h*2
        val raw = pool.pollFirst()?.takeIf { it.size == size } ?: ByteArray(size)
        for (p in 0 until w*h) {
            val i = p*4
            val r = rgba[i].toInt() and 255; val g = rgba[i+1].toInt() and 255; val b = rgba[i+2].toInt() and 255
            val value = ((r and 248) shl 8) or ((g and 252) shl 3) or (b ushr 3)
            raw[2*p] = value.toByte(); raw[2*p+1] = (value ushr 8).toByte()
        }
        val frame = Frame(++id,time,w,h,raw,candidates)
        ring.add(frame)
        if (time <= until) save(frame)
        return id
    }
    fun pin(anchor: Double) {
        until = maxOf(until,anchor+1000)
        for (frame in ring) if (frame.time in (anchor-1500)..(anchor+1000)) save(frame)
    }
    private fun save(frame: Frame) {
        val future = CompletableFuture<Saved>()
        if (saved.putIfAbsent(frame.id,future) != null) return
        writeSlots.acquireUninterruptibly()
        writer.execute {
            try {
                check(!storageFailed) { "Review storage is full" }
                val meta = frame.candidates.candidateJson().toString().toByteArray()
                val offset = archive.filePointer
                archive.write(frame.rgb565); archive.write(meta)
                future.complete(Saved(offset,frame.w,frame.h,meta.size))
            } catch (e: Exception) {
                future.completeExceptionally(e)
                if (!storageFailed) report("Could not save review frames. Check free storage.")
                storageFailed = true
            } finally { writeSlots.release() }
        }
    }
    /** Called by WebView's resource thread. Only requested review/export images are JPEG encoded. */
    fun read(id: Long, metadata: Boolean): ByteArray? {
        val location = saved[id]?.get() ?: return null
        val size = location.w*location.h*2
        val raw = ByteArray(if (metadata) location.metaSize else size)
        RandomAccessFile(file,"r").use {
            it.seek(location.offset + if (metadata) size.toLong() else 0L); it.readFully(raw)
        }
        if (metadata) return raw
        val bitmap = Bitmap.createBitmap(location.w,location.h,Bitmap.Config.RGB_565)
        try {
            // Android aligns bitmap rows on some devices, including odd-width portrait images.
            val pixels = if (bitmap.rowBytes == location.w*2) raw else ByteArray(bitmap.rowBytes*location.h).also {
                for (y in 0 until location.h) raw.copyInto(it,y*bitmap.rowBytes,y*location.w*2,(y+1)*location.w*2)
            }
            bitmap.copyPixelsFromBuffer(ByteBuffer.wrap(pixels))
            return ByteArrayOutputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG,68,it)); it.toByteArray() }
        } finally { bitmap.recycle() }
    }
    override fun close() {
        reset()
        writer.execute { archive.close(); file.delete() }
        writer.shutdown()
    }
}
