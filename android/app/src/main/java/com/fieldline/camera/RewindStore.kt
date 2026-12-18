package com.fieldline.camera

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.roundToInt

internal data class RewindFrame(val id: Long, val time: Double, val width: Int, val height: Int)
internal class RewindRaw(val width: Int, val height: Int, val rgb565: ByteArray)

internal class RewindStore(private val dir: File, private val executor: Executor, private val segmentMs: Double = 5000.0,
                           private val keepSegments: Int = 4, private val maxFps: Double = 60.0) : Closeable {
    private data class Entry(val frame: RewindFrame, val file: File, val offset: Long)
    private var tail: CompletableFuture<*> = CompletableFuture.completedFuture(Unit)
    private val queued = AtomicInteger()
    private var held = false
    private var closed = false
    private var lastTime = Double.NEGATIVE_INFINITY
    // The index, segments and writer belong to the ordered IO queue.
    private val index = linkedMapOf<Long, Entry>()
    private val segments = ArrayDeque<File>()
    private var writer: RandomAccessFile? = null
    private var segmentStart = Double.NEGATIVE_INFINITY
    private var number = 0L
    private var failure: IOException? = null

    init {
        require(keepSegments > 0 && segmentMs > 0 && maxFps > 0)
        check(dir.isDirectory || dir.mkdirs())
        dir.listFiles()?.filter { it.name.startsWith("rewind-") && it.name.endsWith(".raw") }?.forEach { it.delete() }
    }

    @Synchronized private fun <T> enqueue(task: () -> T): CompletableFuture<T> {
        val result = tail.handleAsync({ _, _ -> task() }, executor)
        tail = result
        return result
    }

    @Synchronized fun add(time: Double, w: Int, h: Int, rgba: ByteArray) {
        if (closed || held || time-lastTime < 1000/maxFps-1 || queued.get() >= 120) return
        val raw = ByteArray(w*h*2)
        for (p in 0 until w*h) {
            val i = p*4
            val r = rgba[i].toInt() and 255; val g = rgba[i+1].toInt() and 255; val b = rgba[i+2].toInt() and 255
            val value = ((r and 248) shl 8) or ((g and 252) shl 3) or (b ushr 3)
            raw[2*p] = value.toByte(); raw[2*p+1] = (value ushr 8).toByte()
        }
        lastTime = time
        queued.incrementAndGet()
        enqueue<Unit> {
            try {
                if (failure == null) append(time,w,h,raw)
            } catch (e: IOException) { failure = e }
            finally { queued.decrementAndGet() }
        }
    }

    private fun append(time: Double, w: Int, h: Int, raw: ByteArray) {
        val frame = RewindFrame(++number,time,w,h)
        if (time-segmentStart >= segmentMs) {
            writer?.close()
            val file = File(dir,"rewind-$number.raw")
            writer = RandomAccessFile(file,"rw")
            segmentStart = time
            segments.addLast(file)
            if (segments.size > keepSegments) {
                val old = segments.removeFirst()
                index.entries.removeAll { it.value.file == old }
                if (!old.delete()) throw IOException("Could not rotate rewind")
            }
        }
        val out = requireNotNull(writer)
        val offset = out.filePointer
        out.write(raw)
        index[number] = Entry(frame,segments.last(),offset)
    }

    @Synchronized fun hold(on: Boolean) {
        held = on
        if (on) tail.get()
    }

    fun frames(since: Double): List<RewindFrame> = enqueue {
        val newest = index[number]?.frame?.time ?: Double.NEGATIVE_INFINITY
        index.values.map { it.frame }.filter { it.time > since && it.time >= newest-15000 }
    }.get()

    private fun read(entry: Entry): RewindRaw {
        val frame = entry.frame
        val bytes = ByteArray(frame.width*frame.height*2)
        RandomAccessFile(entry.file,"r").use { it.seek(entry.offset); it.readFully(bytes) }
        return RewindRaw(frame.width,frame.height,bytes)
    }

    fun readRaw(id: Long): RewindRaw? = enqueue { index[id]?.let(::read) }.get()

    private fun sample(entries: List<Entry>, n: Int): List<Entry> {
        if (entries.size <= n) return entries
        if (n <= 0) return emptyList()
        if (n == 1) return listOf(entries[entries.size/2])
        return List(n) { i -> entries[(i.toDouble()*(entries.size-1)/(n-1)).roundToInt()] }
    }

    fun clip(from: Double, to: Double, limit: Int = 120): List<Pair<RewindFrame,RewindRaw>> = enqueue {
        failure?.let { throw it }
        val entries = index.values.filter { it.frame.time in from..to }
        val (center,rest) = entries.partition { abs(it.frame.time-(from+to)/2) <= 100 }
        (sample(center,limit)+sample(rest,limit-center.size)).sortedBy { it.frame.time }.map { it.frame to read(it) }
    }.get()

    @Synchronized override fun close() {
        if (closed) return
        closed = true
        enqueue {
            writer?.close(); writer = null
            segments.forEach { it.delete() }; segments.clear(); index.clear()
        }.get()
    }
}
