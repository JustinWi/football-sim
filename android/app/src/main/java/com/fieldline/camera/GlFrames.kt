package com.fieldline.camera

import android.graphics.SurfaceTexture
import android.opengl.EGL14.*
import android.opengl.EGL15.EGL_OPENGL_ES3_BIT
import android.opengl.EGLConfig
import android.opengl.GLES11Ext.GL_TEXTURE_EXTERNAL_OES
import android.opengl.GLES20.*
import android.os.Handler
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.roundToInt

/** One camera output. The pbuffer is the analysis size, independent of the display and WebView. */
internal class GlFrames(mode: Mode, orientation: FrameOrientation, handler: Handler,
                        onFrame: (Long, Int, Int, ByteArray) -> Unit, onError: (Exception) -> Unit,
                        private val onPreview: (Boolean) -> Unit) : AutoCloseable {
    val width: Int
    val height: Int
    val surface: Surface
    private val display = eglGetDisplay(EGL_DEFAULT_DISPLAY)
    private var context = EGL_NO_CONTEXT
    private var buffer = EGL_NO_SURFACE
    private var preview: PreviewWindow? = null
    private var readback: PixelReadback? = null
    private val capture = handler
    private val uprightW = orientation.uprightWidth(mode.width, mode.height)
    private val uprightH = orientation.uprightHeight(mode.width, mode.height)
    private var texture: SurfaceTexture? = null
    private var closed = false

    init {
        val analysisEdge = when {
            mode.fps >= 240 -> 224.0
            mode.fps >= 120 -> 256.0
            else -> 320.0
        }
        val scale = minOf(1.0,analysisEdge/maxOf(uprightW,uprightH))
        width = (uprightW*scale).roundToInt().coerceAtLeast(1)
        height = (uprightH*scale).roundToInt().coerceAtLeast(1)
        try {
            check(eglInitialize(display,IntArray(1),0,IntArray(1),0)) { "EGL initialization failed" }
            val configs = arrayOfNulls<EGLConfig>(1)
            val attributes = intArrayOf(EGL_SURFACE_TYPE,EGL_PBUFFER_BIT or EGL_WINDOW_BIT,EGL_RENDERABLE_TYPE,EGL_OPENGL_ES3_BIT,
                EGL_RED_SIZE,8,EGL_GREEN_SIZE,8,EGL_BLUE_SIZE,8,EGL_ALPHA_SIZE,8,EGL_NONE)
            check(eglChooseConfig(display,attributes,0,configs,0,1,IntArray(1),0) && configs[0] != null)
            val config = requireNotNull(configs[0])
            context = eglCreateContext(display,configs[0],EGL_NO_CONTEXT,intArrayOf(EGL_CONTEXT_CLIENT_VERSION,3,EGL_NONE),0)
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
            attach(GL_VERTEX_SHADER,"attribute vec2 p; attribute vec2 uv; uniform vec4 crop; varying vec2 v; void main(){gl_Position=vec4(p,0.,1.); v=crop.xy+crop.zw*uv;}")
            attach(GL_FRAGMENT_SHADER,"#extension GL_OES_EGL_image_external : require\nprecision mediump float; uniform samplerExternalOES tex; varying vec2 v; void main(){gl_FragColor=texture2D(tex,v);}")
            glLinkProgram(program)
            val status = IntArray(1)
            glGetProgramiv(program,GL_LINK_STATUS,status,0)
            check(status[0] != 0) { glGetProgramInfoLog(program) }
            glUseProgram(program)
            val positions = floatArrayOf(-1f,-1f,1f,-1f,-1f,1f,1f,1f)
            val screenPositions = floatArrayOf(-1f,1f,1f,1f,-1f,-1f,1f,-1f)
            val coords = FloatArray(8)
            // Readback row zero is our top row. Invert the sensor rotation before sampling the OES texture.
            for (i in 0..3) {
                val x = (i%2).toDouble(); val y = (i/2).toDouble()
                coords[2*i] = orientation.sensorX(x,y).toFloat()
                coords[2*i+1] = orientation.sensorY(x,y).toFloat()
            }
            val positionBytes = positions.size*4
            val vertexBytes = (positions.size+screenPositions.size+coords.size)*4
            val vertices = ByteBuffer.allocateDirect(vertexBytes).order(ByteOrder.nativeOrder()).asFloatBuffer()
            vertices.put(positions).put(screenPositions).put(coords).position(0)
            val vertexBuffer = IntArray(1)
            glGenBuffers(1,vertexBuffer,0)
            glBindBuffer(GL_ARRAY_BUFFER,vertexBuffer[0])
            glBufferData(GL_ARRAY_BUFFER,vertices.capacity()*4,vertices,GL_STATIC_DRAW)
            val posLoc = glGetAttribLocation(program,"p"); val uvLoc = glGetAttribLocation(program,"uv")
            glEnableVertexAttribArray(posLoc); glEnableVertexAttribArray(uvLoc)
            glVertexAttribPointer(uvLoc,2,GL_FLOAT,false,0,positionBytes*2)
            val crop = glGetUniformLocation(program,"crop")
            val id = IntArray(1); glGenTextures(1,id,0)
            glBindTexture(GL_TEXTURE_EXTERNAL_OES,id[0])
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_MIN_FILTER,GL_LINEAR)
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_MAG_FILTER,GL_LINEAR)
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_WRAP_S,GL_CLAMP_TO_EDGE)
            glTexParameteri(GL_TEXTURE_EXTERNAL_OES,GL_TEXTURE_WRAP_T,GL_CLAMP_TO_EDGE)
            val input = SurfaceTexture(id[0])
            texture = input
            input.setDefaultBufferSize(mode.width,mode.height)
            val pipeline = PixelReadback(width,height,onFrame)
            readback = pipeline
            val transform = FloatArray(16)
            var last = Long.MIN_VALUE
            var lastPreview = 0L
            val presenter = PreviewWindow(display,config,context,uprightW,uprightH) { shown ->
                capture.post { if (!closed) onPreview(shown) }
            }
            preview = presenter
            input.setOnFrameAvailableListener({
                if (!closed) try {
                    input.updateTexImage()
                    val time = input.timestamp
                    if (time != last) {
                        last = time
                        // Camera2 may already tag this queue with a rotation and a flip. Keep its
                        // crop in raw buffer coordinates and apply our own orientation exactly once.
                        input.getTransformMatrix(transform)
                        val dx = transform[0] + transform[4]
                        val dy = transform[1] + transform[5]
                        glUniform4f(crop, transform[12]+minOf(0f,dx), transform[13]+minOf(0f,dy),
                            kotlin.math.abs(dx), kotlin.math.abs(dy))
                        val present = time-lastPreview >= 16_000_000 && presenter.beginFrame()
                        if (present) {
                            lastPreview = time
                            glVertexAttribPointer(posLoc,2,GL_FLOAT,false,0,positionBytes)
                            glDrawArrays(GL_TRIANGLE_STRIP,0,4)
                            glBindFramebuffer(GL_FRAMEBUFFER,0)
                            presenter.present()
                        }
                        glViewport(0,0,width,height)
                        glVertexAttribPointer(posLoc,2,GL_FLOAT,false,0,0)
                        glDrawArrays(GL_TRIANGLE_STRIP,0,4)
                        pipeline.submit(time)
                    }
                } catch (e: Exception) { onError(e) }
            },handler)
            surface = Surface(input)
        } catch (e: Exception) { releaseGl(); throw e }
    }
    fun setPreview(surface: Surface?, detached: () -> Unit = {}) {
        preview?.setSurface(surface,detached) ?: detached()
    }
    private fun releaseGl() {
        closed = true
        texture?.setOnFrameAvailableListener(null); texture?.release()
        if (display != EGL_NO_DISPLAY) {
            preview?.close()
            readback?.close()
            if (preview != null) onPreview(false)
            eglMakeCurrent(display,EGL_NO_SURFACE,EGL_NO_SURFACE,EGL_NO_CONTEXT)
            if (buffer != EGL_NO_SURFACE) eglDestroySurface(display,buffer)
            if (context != EGL_NO_CONTEXT) eglDestroyContext(display,context)
            eglTerminate(display); eglReleaseThread()
        }
    }
    override fun close() { surface.release(); releaseGl() }
}
