package com.fieldline.camera

import org.junit.Assert.*
import org.junit.Test

class CaptureModesTest {
    private val small = StreamSize(640,480,16_666_667)
    private val slow = StreamSize(1280,720,33_333_333)
    private val ranges = listOf(15 to 30,30 to 30,30 to 60,60 to 60)
    @Test fun rejectedSessionsFallThroughInAdvertisedOrder() {
        val first = Mode(true,1280,720,240,240)
        val second = Mode(true,1280,720,120,120)
        val regular60 = Mode(false,640,480,60,60)
        val regular30 = Mode(false,640,480,30,30)
        val options = captureModes(listOf(second,first),ranges,listOf(slow,small))
        for (winner in listOf(first,second,regular60,regular30)) {
            val accepts = setOf(winner,regular30)
            assertEquals(winner,options.first { it in accepts })
        }
        assertEquals(listOf(first,second,regular60),options.take(3))
        assertFalse(options.any { !it.highSpeed && it.width == 1280 && it.fps == 60 })
    }
    @Test fun probeUsesMeasuredTransferToChooseFallback() {
        val fast = Mode(true,1280,720,240,240)
        val slower = fast.copy(low=120,fps=120)
        val regular = Mode(false,640,480,60,60)
        val plan = ModeProbe(listOf(fast,slower,regular))
        assertEquals(fast,plan.next()); assertFalse(plan.accepts(92.0))
        assertEquals(slower,plan.next()); assertFalse(plan.accepts(30.0))
        assertEquals(fast,plan.next()); assertTrue(plan.accepts(92.0))
        // If reopening fails, keep probing regular outputs.
        assertEquals(regular,plan.next()); assertTrue(plan.accepts(59.8))
        assertNull(plan.next())
    }
    @Test fun transferGapsUseCameraFramesEvenWhenExposureSlowsTheSensor() {
        val transfers = TransferCount()
        transfers.delivered(10); transfers.capture(10,100)
        transfers.capture(40,101); transfers.delivered(40)
        assertTrue(transfers.matched)
        assertEquals(0L,transfers.dropped)
        transfers.capture(50,102)
        transfers.delivered(60); transfers.capture(60,103)
        assertEquals(1L,transfers.dropped)
    }
    @Test fun regularOnlyCameraUsesActualMaximum() {
        assertEquals(Mode(false,640,480,60,60),captureModes(emptyList(),ranges,listOf(slow,small)).first())
        assertEquals(Mode(false,1280,720,30,30),captureModes(emptyList(),ranges,listOf(slow)).first())
        assertTrue(captureModes(emptyList(),emptyList(),emptyList()).isEmpty())
    }
    @Test fun regularPreviewPrefers720pAtTheSameDeliveryRate() {
        val sizes = listOf(StreamSize(1920,1080,16_666_667),small,StreamSize(1280,720,16_666_667))
        assertEquals(Mode(false,1280,720,60,60),captureModes(emptyList(),ranges,sizes).first())
    }
    @Test fun highSpeedNeedsAnAdvertisedFixedHdPair() {
        val hd120 = Mode(true,1280,720,120,120)
        val advertised = listOf(Mode(true,960,720,240,240),hd120.copy(low=30,fps=240),hd120)
        val modes = captureModes(advertised,ranges,listOf(small))
        assertEquals(listOf(hd120),modes.filter { it.highSpeed })
        assertEquals(hd120,modes.first())
    }

    @Test fun fixedAeBeatsHigherVariableCeilingIndoors() {
        val ae = listOf(15 to 60,24 to 24,30 to 30)
        assertEquals(Mode(false,640,480,30,30),captureModes(emptyList(),ae,listOf(small)).first())
        assertEquals(Mode(false,640,480,15,30),captureModes(emptyList(),listOf(15 to 30),listOf(small)).first())
    }

    @Test fun aFastEncoderCannotQualifySlowLiveFrames() {
        val fast = Mode(true,1280,720,240,240)
        val slower = fast.copy(low=120,fps=120)
        val plan = ModeProbe(probeModes(listOf(fast,slower)))
        assertEquals(fast,plan.next())
        assertFalse(plan.accepts(31.0))
        assertEquals(fast.copy(path=OutputPath.DECODED_RECORDING),plan.next())
        assertEquals(fast.copy(path=OutputPath.PREVIEW_AND_RECORDING),plan.next())
        assertFalse(plan.accepts(30.0))
        assertEquals(slower,plan.next())
        assertTrue(plan.accepts(119.0))
    }

    @Test fun equallyThrottledOutputsKeepReplay() {
        val fast = Mode(true,1280,720,240,240)
        val plan = ModeProbe(probeModes(listOf(fast)))
        plan.next(); assertFalse(plan.accepts(30.1))
        plan.next() // Full-rate live decoder unavailable.
        plan.next(); assertFalse(plan.accepts(30.0))
        assertEquals(fast.copy(path=OutputPath.PREVIEW_AND_RECORDING),plan.next())
    }

    @Test fun sensorRateIsIndependentOfPipelineDrops() {
        val transfers = TransferCount()
        val delivered = DeliveryRate()
        for (i in 0L..120L) {
            val stamp = i*1_000_000_000/240
            transfers.capture(stamp,i)
            if (i%8 == 0L) {
                transfers.delivered(stamp)
                delivered.completed(i/8*50_000_000)
            }
        }
        assertEquals(240.0,requireNotNull(transfers.sensorFps),.01)
        assertEquals(20.0,delivered.fps,.01)
        assertEquals(105L,transfers.dropped)
    }
}
