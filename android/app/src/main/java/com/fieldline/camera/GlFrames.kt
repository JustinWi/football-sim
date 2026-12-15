package com.fieldline.camera

import android.graphics.SurfaceTexture
import android.opengl.EGL14.*
import android.opengl.EGLConfig
import android.opengl.GLES11Ext.GL_TEXTURE_EXTERNAL_OES
import android.opengl.GLES20.*
import android.os.Handler
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.roundToInt

/** One camera output. The pbuffer is the analysis size, independent of the display and WebView. */
internal class GlFrames(mode: Mode, rotation: Int, mirror: Boolean, handler: Handler,
                        onFrame: (Long, Int, Int, ByteArray) -> Unit, onError: (Exception) -> Unit) : AutoCloseable {
    val width: Int
    val height: Int
    val surface: Surface
    private val display = eglGetDisplay(EGL_DEFAULT_DISPLAY)
    private var context = EGL_NO_CONTEXT
    private var buffer = EGL_NO_SURFACE
    private var texture: SurfaceTexture? = null
    private var closed = false

    init {
        val sideways = rotation % 180 != 0
        val uprightW = if (sideways) mode.height else mode.width
        val uprightH = if (sideways) mode.width else mode.height
        val scale = minOf(1.0,320.0/maxOf(uprightW,uprightH))
        width = (uprightW*scale).roundToInt().coerceAtLeast(1)
        height = (uprightH*scale).roundToInt().coerceAtLeast(1)
        try {
            check(eglInitialize(display,IntArray(1),0,IntArray(1),0)) { "EGL initialization failed" }
            val configs = arrayOfNulls<EGLConfig>(1)
            val attributes = intArrayOf(EGL_SURFACE_TYPE,EGL_PBUFFER_BIT,EGL_RENDERABLE_TYPE,EGL_OPENGL_ES2_BIT,
                EGL_RED_SIZE,8,EGL_GREEN_SIZE,8,EGL_BLUE_SIZE,8,EGL_ALPHA_SIZE,8,EGL_NONE)
            check(eglChooseConfig(display,attributes,0,configs,0,1,IntArray(1),0) && configs[0] != null)
            context = eglCreateContext(display,configs[0],EGL_NO_CONTEXT,intArrayOf(EGL_CONTEXT_CLIENT_VERSION,2,EGL_NONE),0)
            buffer = eglCreatePbufferSurface(display,configs[0],intArrayOf(EGL_WIDTH,width,EGL_HEIGHT,height,EGL_NONE),0)
            check(eglMakeCurrent(display,buffer,buffer,context))
            val program = glCreateProgram()
            fun attach(type: Int, source: String) {
                val shader = glCreateShader(type)
                glShaderSource(shader,source); glCompileShader(shader)
                val status = IntArray(1)
                glGetShaderiv(shader,GL_COMPILE_STATUS,status,0)
                check(status[0] != 0) { glGetShaderInfoLog(shader) }
                glAttachShader(program,shader); glDeleteShader(shader)
            }
            attach(GL_VERTEX_SHADER,"attribute vec2 p; attribute vec2 uv; uniform mat4 st; varying vec2 v; void main(){gl_Position=vec4(p,0.,1.); v=(st*vec4(uv,0.,1.)).xy;}")
            attach(GL_FRAGMENT_SHADER,"#extension GL_OES_EGL_image_external : require\nprecision mediump float; uniform samplerExternalOES tex; varying vec2 v; void main(){gl_FragColor=texture2D(tex,v);}")
            glLinkProgram(program)
            val status = IntArray(1)
            glGetProgramiv(program,GL_LINK_STATUS,status,0)
            check(status[0] != 0) { glGetProgramInfoLog(program) }
            glUseProgram(program)
            fun floats(values: FloatArray) = ByteBuffer.allocateDirect(4*values.size).order(ByteOrder.nativeOrder())
                .asFloatBuffer().apply { put(values); position(0) }
            val positions = floats(floatArrayOf(-1f,-1f,1f,-1f,-1f,1f,1f,1f))
            val coords = FloatArray(8)
            // Readback row zero is our top row. Invert the sensor rotation before sampling the OES texture.
            for (i in 0..3) {
                val x = (if (mirror) 1-i%2 else i%2).toFloat(); val y = (i/2).toFloat()
                val (u,v) = when(rotation) { 90 -> y to 1-x; 180 -> 1-x to 1-y; 270 -> 1-y to x; else -> x to y }
                coords[2*i] = u; coords[2*i+1] = 1-v
            }
            val uv = floats(coords)
            val posLoc = glGetAttribLocation(program,"p"); val uvLoc = glGetAttribLocation(program,"uv")
            glEnableVertexAttribArray(posLoc); glEnableVertexAttribArray(uvLoc)
            val st = glGetUniformLocation(program,"st")
            val id = IntArray(1); glGenTextures(1,id,0)
            glBindTexture(GL_TEXTURE_EXTERNAL_OES,id[0])
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_MIN_FILTER,GL_LINEAR)
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_MAG_FILTER,GL_LINEAR)
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_WRAP_S,GL_CLAMP_TO_EDGE)
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_WRAP_T,GL_CLAMP_TO_EDGE)
            val input = SurfaceTexture(id[0])
            texture = input
            input.setDefaultBufferSize(mode.width,mode.height)
            val read = ByteBuffer.allocateDirect(width*height*4)
            val rgba = ByteArray(read.capacity())
            val transform = FloatArray(16)
            var last = Long.MIN_VALUE
            glViewport(0,0,width,height)
            input.setOnFrameAvailableListener({
                if (!closed) try {
                    input.updateTexImage()
                    val time = input.timestamp
                    if (time != last) {
                        last = time
                        input.getTransformMatrix(transform); glUniformMatrix4fv(st,1,false,transform,0)
                        glVertexAttribPointer(posLoc,2,GL_FLOAT,false,0,positions)
                        glVertexAttribPointer(uvLoc,2,GL_FLOAT,false,0,uv)
                        glDrawArrays(GL_TRIANGLE_STRIP,0,4)
                        read.clear(); glReadPixels(0,0,width,height,GL_RGBA,GL_UNSIGNED_BYTE,read)
                        check(glGetError() == GL_NO_ERROR) { "GPU frame read failed" }
                        read.rewind(); read.get(rgba)
                        onFrame(time,width,height,rgba)
                    }
                } catch (e: Exception) { onError(e) }
            },handler)
            surface = Surface(input)
        } catch (e: Exception) { releaseGl(); throw e }
    }
    private fun releaseGl() {
        closed = true
        texture?.setOnFrameAvailableListener(null); texture?.release()
        if (display != EGL_NO_DISPLAY) {
            eglMakeCurrent(display,EGL_NO_SURFACE,EGL_NO_SURFACE,EGL_NO_CONTEXT)
            if (buffer != EGL_NO_SURFACE) eglDestroySurface(display,buffer)
            if (context != EGL_NO_CONTEXT) eglDestroyContext(display,context)
            eglTerminate(display); eglReleaseThread()
        }
    }
    override fun close() { surface.release(); releaseGl() }
}
