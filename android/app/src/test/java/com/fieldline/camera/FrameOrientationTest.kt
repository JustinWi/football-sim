package com.fieldline.camera

import org.junit.Assert.assertEquals
import org.junit.Test

class FrameOrientationTest {
    @Test fun sensorToDisplayClockwiseBeforeMirror() {
        fun check(sensor: Int, front: Boolean, expected: List<Int>) {
            for ((display, degrees) in expected.withIndex()) {
                assertEquals(FrameOrientation(degrees, front), FrameOrientation.fromDisplay(sensor, display, front))
            }
        }
        check(90, false, listOf(90, 0, 270, 180))
        check(270, false, listOf(270, 180, 90, 0))
        check(90, true, listOf(90, 180, 270, 0))
        check(270, true, listOf(270, 0, 90, 180))
    }
    @Test fun inverseSamplingRotatesAnAsymmetricImageBeforeMirroring() {
        val sensor = listOf("ABC","DEF")
        fun rows(degrees: Int, mirror: Boolean): List<String> {
            val orientation = FrameOrientation(degrees,mirror)
            val w = orientation.uprightWidth(3,2)
            val h = orientation.uprightHeight(3,2)
            return List(h) { row -> (0 until w).joinToString("") { column ->
                val x = (column+.5)/w; val y = (row+.5)/h
                sensor[(orientation.sensorY(x,y)*2).toInt()][(orientation.sensorX(x,y)*3).toInt()].toString()
            } }
        }
        assertEquals(listOf("DA","EB","FC"),rows(90,false))
        assertEquals(listOf("AD","BE","CF"),rows(90,true))
        assertEquals(listOf("CF","BE","AD"),rows(270,false))
        assertEquals(listOf("FC","EB","DA"),rows(270,true))
    }
}
