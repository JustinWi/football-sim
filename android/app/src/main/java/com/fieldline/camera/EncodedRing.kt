package com.fieldline.camera

import java.util.ArrayDeque

internal data class AccessUnit(val ptsUs: Long, val key: Boolean, val bytes: ByteArray)

/** Immutable access units can be shared with a decoder while the encoder keeps writing. */
internal class EncodedRing(private val durationUs: Long = 3_000_000, private val byteLimit: Int = 32*1024*1024) {
    private val frames = ArrayDeque<AccessUnit>()
    private var bytes = 0

    @Synchronized fun add(unit: AccessUnit) {
        if (frames.isNotEmpty() && unit.ptsUs <= frames.last.ptsUs) return // encoder uses no B frames
        frames.addLast(unit)
        bytes += unit.bytes.size
        while (frames.isNotEmpty() && (unit.ptsUs-frames.first.ptsUs > durationUs || bytes > byteLimit)) {
            bytes -= frames.removeFirst().bytes.size
        }
    }

    @Synchronized fun recentFps(): Double {
        val end = frames.peekLast()?.ptsUs ?: return 0.0
        var intervals = 0
        val units = frames.descendingIterator()
        while (units.hasNext()) {
            val span = end-units.next().ptsUs
            if (span >= 500_000) return intervals*1_000_000.0/span
            intervals++
        }
        return 0.0
    }

    /** Both camera targets receive the same exposure on preview requests. Match those PTS to
     * distinguish sensor time from the monotonic encoder clock on Android 10–12. */
    @Synchronized fun matches(previewUs: List<Long>, shiftUs: Long): Int {
        var index = 0
        var matched = 0
        for (unit in frames) {
            while (index < previewUs.size && previewUs[index]-shiftUs < unit.ptsUs-100) index++
            if (index == previewUs.size) break
            if (kotlin.math.abs(previewUs[index]-shiftUs-unit.ptsUs) <= 100) { matched++; index++ }
        }
        return matched
    }

    /** Include the dependency chain before the requested start. Never cross the throw's end. */
    @Synchronized fun window(startUs: Long, endUs: Long): List<AccessUnit> {
        if (startUs > endUs || frames.isEmpty() || frames.last.ptsUs < endUs-10_000) return emptyList()
        val key = frames.lastOrNull { it.key && it.ptsUs <= startUs }
            ?: frames.firstOrNull { it.key && it.ptsUs <= endUs } ?: return emptyList()
        return frames.filter { it.ptsUs in key.ptsUs..endUs }
    }
}
