package com.fieldline.camera

import android.opengl.GLES20.GL_NO_ERROR
import android.opengl.GLES20.GL_RGBA
import android.opengl.GLES20.GL_UNSIGNED_BYTE
import android.opengl.GLES20.glBindBuffer
import android.opengl.GLES20.glBufferData
import android.opengl.GLES20.glDeleteBuffers
import android.opengl.GLES20.glFlush
import android.opengl.GLES20.glGenBuffers
import android.opengl.GLES20.glGetError
import android.opengl.GLES30.*
import java.nio.ByteBuffer

/** Capture-context FIFO. Each PBO keeps the timestamp of the draw that filled it. */
internal class PixelReadback(private val width: Int, private val height: Int,
                            private val deliver: (Long, Int, Int, ByteArray) -> Unit) {
    private val pixels = ByteArray(width*height*4)
    private val buffers = IntArray(3)
    private val fences = LongArray(buffers.size)
    private val timestamps = LongArray(buffers.size)
    private var head = 0
    private var count = 0

    init {
        glGenBuffers(buffers.size,buffers,0)
        for (buffer in buffers) {
            glBindBuffer(GL_PIXEL_PACK_BUFFER,buffer)
            glBufferData(GL_PIXEL_PACK_BUFFER,pixels.size,null,GL_STREAM_READ)
        }
        glBindBuffer(GL_PIXEL_PACK_BUFFER,0)
    }

    fun submit(timestamp: Long) {
        if (count == buffers.size) drain()
        if (count == buffers.size) return
        val slot = (head+count)%buffers.size
        glBindBuffer(GL_PIXEL_PACK_BUFFER,buffers[slot])
        glReadPixels(0,0,width,height,GL_RGBA,GL_UNSIGNED_BYTE,0)
        glBindBuffer(GL_PIXEL_PACK_BUFFER,0)
        timestamps[slot] = timestamp
        fences[slot] = glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE,0)
        check(fences[slot] != 0L && glGetError() == GL_NO_ERROR) { "GPU readback submission failed" }
        count++
        glFlush()
        drain()
    }

    private fun drain() {
        while (count > 0) {
            when (glClientWaitSync(fences[head],0,0L)) {
                GL_TIMEOUT_EXPIRED -> return
                GL_WAIT_FAILED -> error("GPU readback fence failed")
            }
            glDeleteSync(fences[head])
            fences[head] = 0
            glBindBuffer(GL_PIXEL_PACK_BUFFER,buffers[head])
            val mapped = glMapBufferRange(GL_PIXEL_PACK_BUFFER,0,pixels.size,GL_MAP_READ_BIT) as? ByteBuffer
            checkNotNull(mapped) { "GPU readback mapping failed" }.get(pixels)
            check(glUnmapBuffer(GL_PIXEL_PACK_BUFFER)) { "GPU readback invalidated" }
            glBindBuffer(GL_PIXEL_PACK_BUFFER,0)
            val time = timestamps[head]
            head = (head+1)%buffers.size
            count--
            deliver(time,width,height,pixels)
        }
    }

    fun close() {
        for (fence in fences) if (fence != 0L) glDeleteSync(fence)
        glDeleteBuffers(buffers.size,buffers,0)
    }
}
