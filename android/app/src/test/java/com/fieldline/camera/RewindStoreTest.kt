package com.fieldline.camera

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.Executor
import kotlin.math.abs

class RewindStoreTest {
    @get:Rule val temp = TemporaryFolder()
    private val sync = Executor { it.run() }
    private val pixels = byteArrayOf(255.toByte(),0,0,0, 0,255.toByte(),0,0)
    private val all = Double.NEGATIVE_INFINITY

    private fun RewindStore.frame(ms: Int) = add(ms.toDouble(),2,1,pixels)

    @Test fun capsFrameRateOnCapture() {
        RewindStore(temp.root,sync).use { store ->
            repeat(240) { store.frame(it*4) }
            assertTrue(store.frames(all).size in 59..61)
        }
    }

    @Test fun rotatesFilesAndEvictsTheirIndex() {
        val stale = File(temp.root,"rewind-stale.raw").apply { writeBytes(pixels) }
        RewindStore(temp.root,sync,segmentMs=1000.0,keepSegments=2).use { store ->
            assertFalse(stale.exists())
            store.frame(0)
            val first = store.frames(all).single()
            for (t in 20 until 5000 step 20) store.frame(t)
            val kept = store.frames(all)
            assertEquals(3000.0,kept.first().time,0.0)
            assertEquals(4980.0,kept.last().time,0.0)
            assertEquals(2,temp.root.listFiles()!!.size)
            assertNull(store.readRaw(first.id))
            val raw = store.readRaw(kept.last().id)!!
            assertEquals(2,raw.width); assertEquals(1,raw.height); assertEquals(4,raw.rgb565.size)
            assertEquals(0,raw.rgb565[0].toInt())
            assertEquals(0xf8,raw.rgb565[1].toInt() and 255)
            assertEquals(0xe0,raw.rgb565[2].toInt() and 255)
            assertEquals(0x07,raw.rgb565[3].toInt() and 255)
        }
        assertEquals(0,temp.root.listFiles()!!.size)
    }

    @Test fun listUsesStrictSinceAndFifteenSecondHorizon() {
        RewindStore(temp.root,sync,keepSegments=8).use { store ->
            for (t in 0..20000 step 100) store.frame(t)
            assertEquals(5000.0,store.frames(all).first().time,0.0)
            assertEquals(18100.0,store.frames(18000.0).first().time,0.0)
            assertTrue(store.frames(20000.0).isEmpty())
        }
    }

    @Test fun holdFreezesTheIndexAndPixels() {
        RewindStore(temp.root,sync,segmentMs=1000.0,keepSegments=1).use { store ->
            store.frame(0)
            val before = store.frames(all)
            store.hold(true); store.frame(2000)
            assertEquals(before,store.frames(all))
            assertNotNull(store.readRaw(before.single().id))
            store.hold(false); store.frame(3000)
            assertEquals(3000.0,store.frames(all).single().time,0.0)
            assertNull(store.readRaw(before.single().id))
        }
    }

    @Test fun limitedClipsKeepTheImpactAndSampleTheRest() {
        RewindStore(temp.root,sync).use { store ->
            for (t in 0..2000 step 20) store.frame(t)
            val expected = store.frames(all).filter { abs(it.time-1000) <= 100 }
            val clip = store.clip(500.0,1500.0,17).map { it.first }
            assertEquals(17,clip.size)
            assertEquals(expected,clip.filter { abs(it.time-1000) <= 100 })
            assertEquals(500.0,clip.first().time,0.0)
            assertEquals(1500.0,clip.last().time,0.0)
            assertEquals(clip.sortedBy { it.time }.distinct(),clip)
        }
    }
}
