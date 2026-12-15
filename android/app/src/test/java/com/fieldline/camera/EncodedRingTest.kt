package com.fieldline.camera

import org.junit.Assert.*
import org.junit.Test

class EncodedRingTest {
    @Test fun selectsDecodableThrowWindowAcrossEviction() {
        val ring = EncodedRing(durationUs = 70_000)
        fun add(i: Int) = ring.add(AccessUnit(i*10_000L, i%3 == 0, byteArrayOf(i.toByte())))
        for (i in 0..8) add(i)
        val first = ring.window(65_000, 80_000)
        assertEquals(listOf(6,7,8),first.map { it.bytes.single().toInt() })
        // The requested older keyframe was evicted. Skip its dependent frames.
        assertEquals(listOf(3,4,5),ring.window(10_000,55_000).map { it.bytes.single().toInt() })
        for (i in 9..18) add(i)
        assertTrue(ring.window(20_000,80_000).isEmpty())
        assertTrue(ring.window(175_000,210_000).isEmpty())
        assertEquals(6,first.first().bytes.single().toInt())
    }
    @Test fun partialGopAfterByteLimitCannotBeDecoded() {
        val ring = EncodedRing(byteLimit = 2)
        for (i in 0..2) ring.add(AccessUnit(i.toLong(), i == 0, byteArrayOf(0)))
        assertTrue(ring.window(0,2).isEmpty())
    }
    @Test fun matchesSharedExposuresAcrossLegacyClockBases() {
        val ring = EncodedRing()
        for (i in 0..8) ring.add(AccessUnit(5_000L*i,i == 0,byteArrayOf(0)))
        val preview = listOf(2_000_001L,2_020_000L,2_040_010L)
        assertEquals(0,ring.matches(preview,0))
        assertEquals(3,ring.matches(preview,2_000_000))
    }
    @Test fun probeMeasuresEncodedPicturesIndependentlyOfTheRequestedRate() {
        for (rate in listOf(60,240)) {
            val ring = EncodedRing()
            for (i in 0..rate) ring.add(AccessUnit(i*1_000_000L/rate,i == 0,byteArrayOf(0)))
            assertEquals(rate.toDouble(),ring.recentFps(),.01)
        }
    }
}
