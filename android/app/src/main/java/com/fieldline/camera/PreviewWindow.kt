package com.fieldline.camera

import android.opengl.EGL14.*
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.GLES20.*
import android.opengl.GLES30.GL_SYNC_GPU_COMMANDS_COMPLETE
import android.opengl.GLES30.GL_TIMEOUT_EXPIRED
import android.opengl.GLES30.GL_WAIT_FAILED
import android.opengl.GLES30.glClientWaitSync
import android.opengl.GLES30.glDeleteSync
import android.opengl.GLES30.glFenceSync
import android.opengl.GLES30.glWaitSync
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean

/** One full-resolution GPU texture shared with the presenter. Even interval-zero swaps can stall
 * on BufferQueue. While the presenter owns the texture the capture thread skips the preview pass.
 */
internal class PreviewWindow(private val display: EGLDisplay, private val config: EGLConfig,
    private val shared: EGLContext, private val width: Int, private val height: Int,
    private val state: (Boolean) -> Unit) {
    private val thread = HandlerThread("Camera preview").apply { start() }
    private val worker = Handler(thread.looper)
    private val inUse = AtomicBoolean()
    @Volatile private var available = false
    private var context = EGL_NO_CONTEXT
    private var window = EGL_NO_SURFACE
    private var shown = false
    private var program = 0
    private var position = 0
    private val quad = ByteBuffer.allocateDirect(32).order(ByteOrder.nativeOrder()).asFloatBuffer().apply {
        put(floatArrayOf(-1f,-1f,1f,-1f,-1f,1f,1f,1f)); position(0)
    }

    // Hand off the shared texture in both directions across the two context queues.
    @Volatile private var releaseFence = 0L
    private val texture = IntArray(1)
    private val framebuffer = IntArray(1)
    fun beginFrame(): Boolean {
        if (!available || !inUse.compareAndSet(false,true)) return false
        if (releaseFence != 0L) {
            val status = glClientWaitSync(releaseFence,0,0L)
            if (status == GL_TIMEOUT_EXPIRED) {
                inUse.set(false)
                return false
            }
            check(status != GL_WAIT_FAILED) { "Preview fence failed" }
            glDeleteSync(releaseFence)
            releaseFence = 0
        }
        if (framebuffer[0] == 0) {
            glGenTextures(1,texture,0)
            glBindTexture(GL_TEXTURE_2D,texture[0])
            glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_MIN_FILTER,GL_LINEAR)
            glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_MAG_FILTER,GL_LINEAR)
            glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_WRAP_S,GL_CLAMP_TO_EDGE)
            glTexParameteri(GL_TEXTURE_2D,GL_TEXTURE_WRAP_T,GL_CLAMP_TO_EDGE)
            glTexImage2D(GL_TEXTURE_2D,0,GL_RGBA,width,height,0,GL_RGBA,GL_UNSIGNED_BYTE,null)
            glGenFramebuffers(1,framebuffer,0)
            glBindFramebuffer(GL_FRAMEBUFFER,framebuffer[0])
            glFramebufferTexture2D(GL_FRAMEBUFFER,GL_COLOR_ATTACHMENT0,GL_TEXTURE_2D,texture[0],0)
            if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
                glBindFramebuffer(GL_FRAMEBUFFER,0)
                glGetError()
                return false
            }
        } else glBindFramebuffer(GL_FRAMEBUFFER,framebuffer[0])
        glViewport(0,0,width,height)
        return true
    }

    fun present() {
        val ready = glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE,0)
        glFlush()
        worker.post {
            try {
                if (window != EGL_NO_SURFACE && available) {
                    glWaitSync(ready,0,-1L)
                    glDeleteSync(ready)
                    glViewport(0,0,width,height)
                    glBindTexture(GL_TEXTURE_2D,texture[0])
                    glDrawArrays(GL_TRIANGLE_STRIP,0,4)
                    releaseFence = glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE,0)
                    glFlush()
                    if (eglSwapBuffers(display,window)) {
                        if (!shown) { shown = true; state(true) }
                    } else detach()
                } else releaseFence = ready
            } finally { inUse.set(false) }
        }
    }

    fun setSurface(surface: Surface?, detached: () -> Unit = {}) {
        available = false
        worker.post {
            try {
                detach()
                if (surface?.isValid == true) {
                    if (context == EGL_NO_CONTEXT) {
                        context = eglCreateContext(display,config,shared,intArrayOf(EGL_CONTEXT_CLIENT_VERSION,3,EGL_NONE),0)
                    }
                    window = eglCreateWindowSurface(display,config,surface,intArrayOf(EGL_NONE),0)
                    if (window != EGL_NO_SURFACE && eglMakeCurrent(display,window,window,context)) {
                        eglSwapInterval(display,0)
                        if (program == 0) setupProgram()
                        available = true
                    }
                }
            } catch (e: RuntimeException) {
                android.util.Log.w("Fieldline","Preview window unavailable",e)
                detach()
            } finally { detached() }
        }
    }

    private fun setupProgram() {
        program = glCreateProgram()
        fun attach(kind: Int, source: String) {
            val shader = glCreateShader(kind)
            glShaderSource(shader,source); glCompileShader(shader)
            glAttachShader(program,shader); glDeleteShader(shader)
        }
        attach(GL_VERTEX_SHADER,"attribute vec2 p; varying vec2 uv; void main(){gl_Position=vec4(p,0.,1.); uv=.5*p+.5;}")
        attach(GL_FRAGMENT_SHADER,"precision mediump float; varying vec2 uv; uniform sampler2D tex; void main(){gl_FragColor=texture2D(tex,uv);}")
        glLinkProgram(program)
        val status = IntArray(1)
        glGetProgramiv(program,GL_LINK_STATUS,status,0)
        check(status[0] != 0) { glGetProgramInfoLog(program) }
        glUseProgram(program)
        position = glGetAttribLocation(program,"p")
        val buffer = IntArray(1)
        glGenBuffers(1,buffer,0)
        glBindBuffer(GL_ARRAY_BUFFER,buffer[0])
        glBufferData(GL_ARRAY_BUFFER,quad.capacity()*4,quad,GL_STATIC_DRAW)
        glVertexAttribPointer(position,2,GL_FLOAT,false,0,0)
        glEnableVertexAttribArray(position)
    }

    private fun detach() {
        available = false
        if (window != EGL_NO_SURFACE) {
            eglMakeCurrent(display,EGL_NO_SURFACE,EGL_NO_SURFACE,EGL_NO_CONTEXT)
            eglDestroySurface(display,window)
            window = EGL_NO_SURFACE
        }
        if (shown) { shown = false; state(false) }
    }

    fun close() {
        val done = CountDownLatch(1)
        worker.post {
            try {
                detach()
                if (context != EGL_NO_CONTEXT) eglDestroyContext(display,context)
                eglReleaseThread()
            } finally { done.countDown(); thread.quitSafely() }
        }
        done.await()
        if (releaseFence != 0L) glDeleteSync(releaseFence)
    }
}
