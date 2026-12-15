package com.fieldline.camera

internal enum class OutputPath { PREVIEW, DECODED_RECORDING, PREVIEW_AND_RECORDING }

internal data class Mode(val highSpeed: Boolean, val width: Int, val height: Int, val low: Int, val fps: Int,
                         val path: OutputPath = OutputPath.PREVIEW) {
    val replay get() = path != OutputPath.PREVIEW && fps == 240
}
internal data class StreamSize(val width: Int, val height: Int, val minimumNs: Long)
internal fun captureModes(highSpeed: List<Mode>, ranges: List<Pair<Int,Int>>, sizes: List<StreamSize>): List<Mode> {
    val fast = highSpeed.filter {
        it.highSpeed && it.fps == it.low && (it.fps == 240 || it.fps == 120) &&
            maxOf(it.width,it.height) >= 1280 && minOf(it.width,it.height) >= 720
    }
    // A camera without a fixed AE range keeps its variable ranges rather than disappearing.
    val fixed = ranges.filter { (low,high) -> low == high && high > 0 }
    val normal = fixed.ifEmpty { ranges.filter { it.second > 0 } }.flatMap { (low,high) ->
        sizes.filter { it.minimumNs == 0L || it.minimumNs <= (1_000_000_000L+high-1)/high }
            .map { Mode(false,it.width,it.height,low,high) }
    }
    // Prefer a sharp 720p-class stream at each rate, then minimize the full-resolution GPU cost.
    val order = compareByDescending<Mode> { it.fps }.thenByDescending { it.low }
        .thenBy { if (minOf(it.width,it.height) >= 720) 0 else 1 }
        .thenBy { if (minOf(it.width,it.height) >= 720) it.width.toLong()*it.height else -it.width.toLong()*it.height }
    return (fast.sortedWith(order) + normal.sortedWith(order)).distinct()
}

// A two-output constrained session can send only one preview frame per batch. Try
// the dedicated live output first, then measure the replay configuration separately.
internal fun probeModes(modes: List<Mode>) = modes.flatMap {
    when {
        !it.highSpeed -> listOf(it)
        it.fps == 240 -> listOf(it,it.copy(path=OutputPath.DECODED_RECORDING),it.copy(path=OutputPath.PREVIEW_AND_RECORDING))
        else -> listOf(it,it.copy(path=OutputPath.DECODED_RECORDING))
    }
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
        retryBest = measured != null && (next == null || measured.second >= next.fps ||
            (measured.first.replay && measured.second >= next.fps * .98))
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
        if (retryBest) return true
        val previous = best
        if (rate >= .95*mode.fps && (previous == null || rate >= previous.second)) return true
        if (previous == null || rate > previous.second ||
            (mode.replay && rate >= previous.second * .98)) best = mode to rate
        return false
    }
}
