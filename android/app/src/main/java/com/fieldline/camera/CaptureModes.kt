package com.fieldline.camera

internal data class Mode(val highSpeed: Boolean, val width: Int, val height: Int, val low: Int, val fps: Int)
internal data class StreamSize(val width: Int, val height: Int, val minimumNs: Long)
internal fun captureModes(highSpeed: List<Mode>, ranges: List<Pair<Int,Int>>, sizes: List<StreamSize>): List<Mode> {
    val fast = highSpeed.filter { it.highSpeed && it.fps == it.low && it.fps in listOf(240,120) }
    val normal = ranges.flatMap { (low,high) ->
        sizes.filter { it.minimumNs == 0L || it.minimumNs <= 1_000_000_000.0/high*1.02 }
            .map { Mode(false,it.width,it.height,low,high) }
    }
    // Prefer a sharp 720p-class stream at each rate, then minimize the full-resolution GPU cost.
    val order = compareByDescending<Mode> { it.fps }.thenByDescending { it.low }
        .thenBy { if (minOf(it.width,it.height) >= 720) 0 else 1 }
        .thenBy { if (minOf(it.width,it.height) >= 720) it.width.toLong()*it.height else -it.width.toLong()*it.height }
    return (fast.sortedWith(order) + normal.sortedWith(order)).distinct()
}

/** A driver may configure a 240 fps session but throttle its sole preview output. */
internal class ModeProbe(private val options: List<Mode>) {
    var current: Mode? = null
        private set
    var retryBest = false
        private set
    private var index = 0
    private var best: Pair<Mode,Double>? = null

    fun next(): Mode? {
        val next = options.getOrNull(index)
        val measured = best
        retryBest = measured != null && measured.second > (next?.fps ?: 0)
        current = if (measured != null && retryBest) {
            best = null
            measured.first
        } else {
            index++
            next
        }
        return current
    }
    fun accepts(rate: Double): Boolean {
        val mode = requireNotNull(current)
        if (!mode.highSpeed || retryBest || rate >= .8*mode.fps) return true
        if (rate > (best?.second ?: 0.0)) best = mode to rate
        return false
    }
}
