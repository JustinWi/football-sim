package com.fieldline.camera

import kotlin.math.abs
import kotlin.math.hypot

internal data class CameraProfile(
    val id: String, val facing: String, val focalLengths: List<Float>, val sensorDiagonalMm: Double?,
    val logical: Boolean?, val physicalIds: Set<String>, val highSpeed: List<Mode>,
    val aeRanges: List<Pair<Int,Int>>, val sizes: List<StreamSize>
) {
    val modes = captureModes(highSpeed,aeRanges,sizes)
    val preferred = modes.firstOrNull()
    // Full-frame equivalents distinguish small-sensor tele lenses from longer main lenses.
    private val equivalent = sensorDiagonalMm?.takeIf { it > 0 }?.let { diagonal ->
        focalLengths.filter { it > 0 }.map { it * hypot(36.0,24.0) / diagonal }.minByOrNull { abs(it-26) }
    }
    val lens = when {
        facing != "Rear" || equivalent == null -> "$facing camera $id"
        equivalent < 20 -> "Ultra wide"
        equivalent >= 40 -> "Telephoto"
        else -> "Main"
    }
    val label = preferred?.let { "$lens · ${it.fps} fps" } ?: lens
}

internal fun bestCamera(cameras: List<CameraProfile>) = cameras.filter { it.preferred != null }
    .sortedWith(compareByDescending<CameraProfile> { it.facing == "Rear" }
        .thenByDescending { it.preferred?.fps }.thenByDescending { it.lens == "Main" })
    .firstOrNull()

internal fun Mode.description() = "${if (highSpeed) "High-speed" else "Regular"} ${width}×${height} [$low,$fps]" +
    when (path) {
        OutputPath.DECODED_RECORDING -> " · H.264 live decode"
        OutputPath.PREVIEW_AND_RECORDING -> " · Preview + H.264"
        OutputPath.PREVIEW -> " · Preview"
    }
