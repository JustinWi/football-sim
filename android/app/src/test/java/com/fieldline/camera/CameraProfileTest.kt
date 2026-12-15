package com.fieldline.camera

import org.junit.Assert.*
import org.junit.Test

class CameraProfileTest {
    private fun rear(id: String,focal: Float,fps: Int) = CameraProfile(id,"Rear",listOf(focal),8.0,
        false,emptySet(),emptyList(),listOf(fps to fps),listOf(StreamSize(1280,720,0)))

    @Test fun namesUseFieldOfViewAndRate() {
        assertEquals("Ultra wide · 60 fps",rear("2",2.4f,60).label)
        assertEquals("Main · 240 fps",rear("0",4.8f,240).label)
        assertEquals("Telephoto · 30 fps",rear("5",4.8f,30).copy(sensorDiagonalMm=3.0).label)
        assertEquals("Front camera 1 · 30 fps",rear("1",4f,30).copy(facing="Front").label)
        assertEquals("Rear camera 7 · 30 fps",rear("7",4f,30).copy(focalLengths=emptyList()).label)
    }

    @Test fun chooseFastestRearThenMainOnATie() {
        val main = rear("0",4.5f,120)
        val wide = rear("2",2.5f,120)
        val tele = rear("4",10f,240)
        val front = tele.copy(id="1",facing="Front")
        assertEquals(tele,bestCamera(listOf(front,main,tele,wide)))
        assertEquals(main,bestCamera(listOf(front,wide,main)))
        assertEquals(front,bestCamera(listOf(front)))
        assertNull(bestCamera(emptyList()))
    }
}
