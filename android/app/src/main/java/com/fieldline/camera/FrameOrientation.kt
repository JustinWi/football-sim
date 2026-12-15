package com.fieldline.camera

/** Clockwise rotation of raw camera pixels into current display coordinates, before selfie mirroring.
 * Display.rotation counts quarter turns from natural orientation (Surface.ROTATION_90 = 1).
 * This is CameraX CameraOrientationUtil.getRelativeImageRotation with a display destination.
 */
internal data class FrameOrientation(val degrees: Int, val mirror: Boolean) {
    fun uprightWidth(w: Int, h: Int) = if (degrees % 180 == 0) w else h
    fun uprightHeight(w: Int, h: Int) = if (degrees % 180 == 0) h else w

    // Inverse lookup. Both coordinate systems have their origin in the top left.
    fun sensorX(x: Double, y: Double): Double {
        val u = if (mirror) 1-x else x
        return when (degrees) { 90 -> y; 180 -> 1-u; 270 -> 1-y; else -> u }
    }
    fun sensorY(x: Double, y: Double): Double {
        val u = if (mirror) 1-x else x
        return when (degrees) { 90 -> 1-u; 180 -> 1-y; 270 -> u; else -> y }
    }

    companion object {
        fun fromDisplay(sensor: Int, displayRotation: Int, front: Boolean): FrameOrientation {
            val display = displayRotation * 90
            return FrameOrientation((sensor + (if (front) display else -display) + 360) % 360, front)
        }
    }
}
