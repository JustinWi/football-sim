package com.fieldline.camera

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.net.Uri
import android.os.*
import android.provider.MediaStore
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.util.Base64
import android.view.View
import android.view.SurfaceView
import android.view.SurfaceHolder
import android.view.Gravity
import android.view.KeyEvent
import android.widget.FrameLayout
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.*
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.OutputStream
import java.net.Inet4Address
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import kotlin.math.*

class MainActivity : Activity() {
    private val origin = "https://fieldline.invalid"
    private lateinit var content: FrameLayout
    private var presenting = false
    private val presentationBack = if (Build.VERSION.SDK_INT >= 33) OnBackInvokedCallback { emit("back",true) } else null
    private lateinit var web: WebView
    private lateinit var cast: CastLink
    private lateinit var previewView: SurfaceView
    private val thread = HandlerThread("Camera2 analysis")
    private lateinit var capture: Handler
    private lateinit var camera: CameraSource
    private lateinit var store: FrameStore
    @Volatile private var calibrating = false
    @Volatile private var rewind: RewindStore? = null
    private val rewindIO = Executors.newSingleThreadExecutor()
    private val log by lazy { CalibrationLog(this,{ rewind },{ emit("notice",it) }) }
    private var tts: TextToSpeech? = null
    private var speechReady = false
    private var latestSpeech: String? = null
    private val pictureIO = Executors.newSingleThreadExecutor()
    private var pictureServer: PictureServer? = null
    private var pictureSession = false
    @Volatile private var pictureGeneration = 0
    private var latestPicture: ByteArray? = null
    private val pictureHandler = Handler(Looper.getMainLooper())
    private var nextPictureAt = 0L
    private val loadPicture = Runnable {
        val png = latestPicture ?: return@Runnable
        val url = pictureServer?.put(png) ?: return@Runnable
        latestPicture = null
        nextPictureAt = SystemClock.uptimeMillis()+700
        cast.showPicture(url)
    }
    private var analyzer: Analyzer? = null
    private var config: JSONObject? = null
    private var generation = -1
    private var change: Double? = null
    private var pending = JSONArray()
    private var lastBatch = 0.0
    private var previewAt = 0.0
    @Volatile private var preview: ByteArray? = null
    private var lightMatrix: DoubleArray? = null
    private var sampleRgb: DoubleArray? = null
    private var clockOffset = 0.0
    private var activeToken = -1
    private var permissionStart: Runnable? = null
    private var openToken = -1
    private var foreground = false
    private var reconnect = false
    @Volatile private var displayRotation = 0
    private fun currentRotation() = if (Build.VERSION.SDK_INT >= 30) display?.rotation ?: 0
        else window.decorView.display?.rotation ?: 0
    private fun updateDisplay(reconfigure: Boolean = false) {
        val next = currentRotation()
        if (next == displayRotation && !reconfigure) return
        displayRotation = next
        if (openToken >= 0 && foreground) emit("reconnect",true)
    }
    private val displays = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(id: Int) {}
        override fun onDisplayRemoved(id: Int) {}
        override fun onDisplayChanged(id: Int) { updateDisplay() }
    }
    private var zipUri: Uri? = null
    private var zipStream: OutputStream? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        thread.start(); capture = Handler(thread.looper)
        val clipDir = File(cacheDir,"review").apply { mkdirs() }
        // Session-only exports. Remove stale archives after process death.
        clipDir.listFiles()?.filter { it.extension == "raw" }?.forEach { it.delete() }
        store = FrameStore(File.createTempFile("throws-", ".raw",clipDir)) { emit("notice",it) }
        displayRotation = currentRotation()
        camera = CameraSource(this,capture,{ displayRotation },{ data ->
            resetTracking()
            val width = data.getInt("captureWidth")
            val height = data.getInt("captureHeight")
            runOnUiThread { previewView.holder.setFixedSize(width,height) }
            emit("ready",data.put("token",activeToken))
        },::onFrame,{ data,pixels,w,h ->
            lighting(data,pixels,w,h)
            emit("stats",data.put("token",activeToken))
        },{ reason -> resetTracking(); emit("error",obj("token" to activeToken,"message" to reason)) },
            { shown -> emit("preview",obj("token" to activeToken,"shown" to shown)) },
            { result -> emit("throwTrack",result.put("token",activeToken)) })
        web = WebView(this)
        web.setBackgroundColor(Color.TRANSPARENT)
        previewView = SurfaceView(this).apply {
            visibility = View.INVISIBLE
            holder.setFormat(PixelFormat.RGBA_8888)
            holder.addCallback(object : SurfaceHolder.Callback {
                override fun surfaceCreated(holder: SurfaceHolder) {}
                override fun surfaceChanged(holder: SurfaceHolder, format: Int, w: Int, h: Int) {
                    val surface = holder.surface
                    capture.post { camera.setPreview(surface) }
                }
                override fun surfaceDestroyed(holder: SurfaceHolder) {
                    // EGL must release the native window before SurfaceHolder takes it back.
                    val detached = CountDownLatch(1)
                    if (capture.post { camera.setPreview(null) { detached.countDown() } }) detached.await()
                }
            })
        }
        web.settings.apply {
            javaScriptEnabled = true; domStorageEnabled = true
            allowFileAccess = false; allowContentAccess = false
        }
        cast = CastLink(this,::emit)
        cast.start()
        web.addJavascriptInterface(Bridge(),"FieldlineCamera")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val uri = request.url
                fun response(type: String, data: ByteArray?, code: Int = if (data == null) 404 else 200) =
                    WebResourceResponse(type,null,code,if (code == 200) "OK" else "Unavailable",
                        mapOf("Cache-Control" to "no-store","Content-Security-Policy" to
                            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'none'; base-uri 'none'"),
                        ByteArrayInputStream(data ?: ByteArray(0)))
                if (uri.scheme != "https" || uri.authority != "fieldline.invalid") return response("text/plain",null)
                return try {
                    when (val path = uri.path) {
                        "/index.html","/app.js","/projection.js","/vision.js","/style.css" -> response(when(path) {
                            "/index.html" -> "text/html"; "/style.css" -> "text/css"; else -> "text/javascript"
                        },assets.open(path.drop(1)).use { it.readBytes() })
                        "/preview" -> response("application/octet-stream",preview)
                        "/rewind" -> {
                            val raw = uri.getQueryParameter("id")?.toLongOrNull()?.let { rewind?.readRaw(it) }
                            response("image/jpeg",raw?.let { rgb565Jpeg(it.width,it.height,it.rgb565) })
                        }
                        "/frame","/candidates" -> {
                            val meta = path == "/candidates"
                            val id = uri.getQueryParameter("id")?.toLongOrNull()
                            response(if (meta) "application/json" else "image/jpeg",id?.let { store.read(it,meta) })
                        }
                        else -> response("text/plain",null)
                    }
                } catch (e: Exception) { response("text/plain",null,500) }
            }
        }
        content = FrameLayout(this)
        content.setBackgroundColor(Color.rgb(20,23,21))
        content.addView(previewView,FrameLayout.LayoutParams(1,1,Gravity.TOP or Gravity.LEFT))
        content.addView(web,FrameLayout.LayoutParams(-1,-1))
        content.setOnApplyWindowInsetsListener { v,insets ->
            if (presenting) v.setPadding(0,0,0,0)
            else v.setPadding(insets.systemWindowInsetLeft,insets.systemWindowInsetTop,insets.systemWindowInsetRight,insets.systemWindowInsetBottom)
            insets
        }
        setContentView(content)
        getSystemService(DisplayManager::class.java)?.registerDisplayListener(displays,Handler(mainLooper))
        web.loadUrl("$origin/index.html")
    }
    private fun emit(name: String, value: Any) {
        val json = if (value is String) JSONObject.quote(value) else value.toString()
        runOnUiThread {
            if (!isDestroyed) {
                if (name == "cast" && value is JSONObject)
                    pictureSession(value.optString("state") == "connected" && value.optBoolean("picture"))
                web.evaluateJavascript("window.fieldlineEvent?.("+JSONObject.quote(name)+","+json+")",null)
            }
        }
    }
    private fun pictureSession(on: Boolean) {
        if (pictureSession == on) return
        pictureSession = on
        val token = ++pictureGeneration
        pictureHandler.removeCallbacks(loadPicture)
        latestPicture = null; nextPictureAt = 0L
        pictureServer?.close(); pictureServer = null
        if (!on) return
        pictureIO.execute {
            val server = runCatching {
                val cm = getSystemService(ConnectivityManager::class.java)
                val address = cm?.getLinkProperties(cm.activeNetwork)?.linkAddresses?.map { it.address }
                    ?.filterIsInstance<Inet4Address>()?.firstOrNull { !it.isLoopbackAddress }
                address?.let { PictureServer(it) }
            }.getOrNull()
            runOnUiThread {
                if (isDestroyed || token != pictureGeneration) server?.close()
                else if (server == null) emit("notice","Connect the phone to the TV's Wi-Fi.")
                else { pictureServer = server; loadPicture.run() }
            }
        }
    }
    @Synchronized private fun setCalibration(on: Boolean) {
        if (calibrating == on || (on && isDestroyed)) return
        if (on) {
            rewind = RewindStore(File(cacheDir,"rewind"),rewindIO)
            log.start()
            calibrating = true
        } else {
            calibrating = false
            log.finish()
            rewind?.close(); rewind = null
        }
    }
    private fun say(text: String) {
        latestSpeech = text
        if (tts == null) {
            tts = TextToSpeech(this) { status -> runOnUiThread {
                if (!isDestroyed) {
                    speechReady = status == TextToSpeech.SUCCESS
                    if (speechReady) latestSpeech?.let { say(it) }
                }
            } }
        } else if (speechReady) {
            tts?.speak(text,TextToSpeech.QUEUE_FLUSH,null,"fieldline")
            latestSpeech = null
        }
    }
    private fun flush() {
        if (pending.length() > 0) {
            emit("frames",obj("generation" to generation,"items" to pending))
            pending = JSONArray()
        }
    }
    private fun resetTracking() {
        flush(); analyzer = null; config = null; generation = -1; change = null; store.reset()
    }
    private fun onFrame(ms: Double,w: Int,h: Int,rgba: ByteArray) {
        val time = ms+clockOffset
        if (config?.optBoolean("projector") != true && ms-previewAt >= 50) {
            preview = rgba.copyOf(); previewAt = ms
        }
        val settings = config ?: return
        val engine = analyzer ?: Analyzer(w,h,settings).also { analyzer = it }
        val candidates = ArrayList<Candidate>()
        val data = engine.frame(rgba,time,change,candidates)
        val frameId = store.add(time,w,h,rgba,candidates)
        if (calibrating) rewind?.add(time,w,h,rgba)
        val track = engine.tracker.track
        data.put("id",frameId).put("time",time).put("displayChangedAt",change ?: JSONObject.NULL)
        // Transfer track deltas. A streak's first endpoint can change on the second sample.
        val length = if (data.optBoolean("settling")) 0 else track.size
        data.put("length",length)
        if (length > 0 && track.last().time == time) {
            data.put("append",track.last().json())
            if (length == 2) data.put("first",track.first().json())
        }
        data.optJSONObject("hit")?.let {
            data.put("firstSeen",engine.tracker.hitFirst)
            val wall = project(settings.getJSONArray("matrix").doubles(),Point(it.getDouble("x"),it.getDouble("y")))
            if (settings.optBoolean("projector") || (wall.x in 0.0..1.0 && wall.y in 0.0..1.0)) store.pin(it.getDouble("time"))
        }
        pending.put(data)
        if (time-lastBatch >= 32 || !data.isNull("hit") || pending.length() >= 12) { flush(); lastBatch = time }
    }
    private fun lighting(data: JSONObject,rgba: ByteArray,w: Int,h: Int) {
        var count = 0; var light = 0.0; var contrast = 0.0
        val step = max(1,w/48)
        for (y in step/2 until h step step) for (x in step/2 until w step step) {
            val point = lightMatrix?.let { project(it,Point((x+.5)/w,(y+.5)/h)) }
            if (point != null && (point.x !in 0.0..1.0 || point.y !in 0.0..1.0)) continue
            val i = 4*(y*w+x)
            val r = rgba[i].toInt() and 255; val g = rgba[i+1].toInt() and 255; val b = rgba[i+2].toInt() and 255
            count++; light += .2126*r+.7152*g+.0722*b
            sampleRgb?.let { contrast += maxOf(abs(r-it[0]),abs(g-it[1]),abs(b-it[2])) }
        }
        if (count > 0) {
            data.put("light",(light/count/2.55).roundToInt())
            if (sampleRgb != null) data.put("contrast",(contrast/count/2.55).roundToInt())
        }
    }
    private inner class Bridge {
        @JavascriptInterface fun calibrating(on: Boolean) = setCalibration(on)
        @JavascriptInterface fun calibrationEvent(json: String, clipFrom: Double, clipTo: Double, source: String): Int =
            if (this@MainActivity.calibrating) log.event(json,clipFrom,clipTo,source) else -1
        @JavascriptInterface fun rewindFrames(since: Double): String {
            val frames = JSONArray()
            rewind?.frames(since)?.forEach { frames.put(obj("id" to it.id,"time" to it.time,"width" to it.width,"height" to it.height)) }
            return frames.toString()
        }
        @JavascriptInterface fun rewindHold(on: Boolean) { rewind?.hold(on) }
        @JavascriptInterface fun speak(text: String) { runOnUiThread { if (!isDestroyed) say(text) } }
        @JavascriptInterface fun castPicture(id: String) { runOnUiThread { cast.selectPicture(id) } }
        @JavascriptInterface fun castImage(base64: String) {
            val token = pictureGeneration
            val png = runCatching { Base64.decode(base64,Base64.NO_WRAP) }.getOrNull() ?: return
            runOnUiThread {
                if (!pictureSession || token != pictureGeneration) return@runOnUiThread
                latestPicture = png
                pictureHandler.removeCallbacks(loadPicture)
                if (pictureServer != null) pictureHandler.postAtTime(loadPicture,nextPictureAt)
            }
        }
        @JavascriptInterface fun castAvailable() = cast.available
        @JavascriptInterface fun castDevices(on: Boolean) { runOnUiThread {
            if (on && Build.VERSION.SDK_INT >= 37 && checkSelfPermission("android.permission.ACCESS_LOCAL_NETWORK") != PackageManager.PERMISSION_GRANTED)
                requestPermissions(arrayOf("android.permission.ACCESS_LOCAL_NETWORK"), 2)
            cast.discover(on)
        } }
        @JavascriptInterface fun castMirror() { runOnUiThread {
            try {
                startActivity(Intent(Settings.ACTION_CAST_SETTINGS))
            } catch (_: ActivityNotFoundException) {
                try {
                    startActivity(Intent("android.settings.WIFI_DISPLAY_SETTINGS"))
                } catch (_: ActivityNotFoundException) {
                    emit("castMirror", false)
                }
            }
        } }
        @JavascriptInterface fun castSelect(id: String) { runOnUiThread { cast.select(id) } }
        @JavascriptInterface fun castStop() { runOnUiThread { cast.stop() } }
        @JavascriptInterface fun castSend(message: String) { runOnUiThread { cast.send(message) } }
        @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME
        @JavascriptInterface fun previewRect(left: Int, top: Int, width: Int, height: Int, corners: Boolean) {
            runOnUiThread {
                (previewView.parent as? FrameLayout)?.setBackgroundColor(if (corners) Color.rgb(16,19,41) else Color.rgb(20,23,21))
                if (width <= 0 || height <= 0) {
                    previewView.visibility = View.INVISIBLE
                } else {
                    val params = previewView.layoutParams as FrameLayout.LayoutParams
                    if (params.width != width || params.height != height) {
                        params.width = width; params.height = height; previewView.layoutParams = params
                    }
                    previewView.translationX = left.toFloat(); previewView.translationY = top.toFloat()
                    previewView.visibility = View.VISIBLE
                }
            }
        }
        @JavascriptInterface fun throwTrack(token: Int, id: Int, anchor: Double, firstSeen: Double, live: String) { capture.post {
            val settings = config
            if (token == generation && settings != null) {
                val points = JSONArray(live)
                val samples = (0 until points.length()).map { i ->
                    val p = points.getJSONObject(i)
                    Sample(Point(p.getDouble("x"),p.getDouble("y")),p.getDouble("time"),null)
                }
                if (samples.isNotEmpty()) camera.refine(ThrowRequest(id,anchor,firstSeen,samples,settings,change),clockOffset)
            }
        } }
        @JavascriptInterface fun cameras() = try { camera.cameras().toString() } catch (e: Exception) { "[]" }
        @JavascriptInterface fun fullscreen(enabled: Boolean) { runOnUiThread {
            if (presenting == enabled) return@runOnUiThread
            presenting = enabled
            val params = window.attributes
            params.layoutInDisplayCutoutMode = when {
                !enabled -> WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT
                Build.VERSION.SDK_INT >= 30 -> WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                else -> WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
            window.attributes = params
            requestedOrientation = when {
                !enabled -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE -> ActivityInfo.SCREEN_ORIENTATION_LOCKED
                else -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
            }
            if (Build.VERSION.SDK_INT >= 33 && presentationBack != null) {
                if (enabled) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT,presentationBack)
                else onBackInvokedDispatcher.unregisterOnBackInvokedCallback(presentationBack)
            }
            if (Build.VERSION.SDK_INT >= 30) {
                window.insetsController?.apply {
                    systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    if (enabled) hide(WindowInsets.Type.systemBars()) else show(WindowInsets.Type.systemBars())
                }
            } else {
                window.decorView.systemUiVisibility = if (enabled)
                    View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    else View.SYSTEM_UI_FLAG_VISIBLE
            }
            content.requestApplyInsets()
        } }
        @JavascriptInterface fun start(token: Int,id: String,us: Int,jsNow: Double) {
            val offset = jsNow-clockMs()
            runOnUiThread {
                openToken = token
                val start = Runnable {
                    if (openToken == token) capture.post {
                        activeToken = token; clockOffset = offset; resetTracking(); preview = null
                        camera.start(id,if (us <= 0) 0 else us.coerceIn(50,33333))
                    }
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    if (foreground) start.run() else reconnect = true
                } else {
                    permissionStart = start
                    requestPermissions(arrayOf(Manifest.permission.CAMERA),1)
                }
            }
        }
        @JavascriptInterface fun stop() { runOnUiThread {
            openToken = -1; permissionStart = null
            capture.post { activeToken = -1; camera.stop(); resetTracking(); preview = null }
        } }
        @JavascriptInterface fun tracking(token: Int,json: String) { capture.post {
            resetTracking()
            if (json.isNotEmpty()) {
                val next = JSONObject(json)
                generation = token; config = next; change = next.optionalDouble("change")
            }
        } }
        @JavascriptInterface fun displayChange(ms: Double) { capture.post { change = ms } }
        @JavascriptInterface fun lighting(matrix: String,rgb: String) { capture.post {
            lightMatrix = if (matrix == "null") null else JSONArray(matrix).doubles()
            sampleRgb = if (rgb == "null") null else JSONArray(rgb).doubles()
        } }
        @JavascriptInterface fun exposure(us: Int) { capture.post { camera.exposure(us) } }
        @JavascriptInterface fun pin(token: Int,anchor: Double) { capture.post { if (token == generation) store.pin(anchor) } }
        @JavascriptInterface fun beginZip(name: String): Boolean = synchronized(this@MainActivity) {
            try {
                finishZip(false)
                require(Regex("football-sim-throws-[0-9-]+\\.zip").matches(name))
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME,name); put(MediaStore.MediaColumns.MIME_TYPE,"application/zip")
                    put(MediaStore.MediaColumns.IS_PENDING,1)
                }
                zipUri = requireNotNull(contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI,values))
                zipStream = requireNotNull(contentResolver.openOutputStream(zipUri!!)); true
            } catch (e: Exception) { finishZip(false); false }
        }
        @JavascriptInterface fun writeZip(part: String): Boolean = synchronized(this@MainActivity) {
            try { requireNotNull(zipStream).write(Base64.decode(part,Base64.NO_WRAP)); true }
            catch (e: Exception) { finishZip(false); false }
        }
        @JavascriptInterface fun endZip(success: Boolean) = finishZip(success)
    }
    @Synchronized private fun finishZip(success: Boolean): Boolean {
        val uri = zipUri ?: return false
        return try {
            zipStream?.close()
            if (success) {
                val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING,0) }
                check(contentResolver.update(uri,values,null,null) == 1)
            } else contentResolver.delete(uri,null,null)
            success
        } catch (e: Exception) { runCatching { contentResolver.delete(uri,null,null) }; false }
        finally { zipUri = null; zipStream = null }
    }
    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code,permissions,results)
        if (code == 2) {
            if (results.firstOrNull() == PackageManager.PERMISSION_GRANTED) cast.restartDiscovery()
            else emit("castDenied", true)
        }
        if (code == 1) {
            val start = permissionStart ?: return
            permissionStart = null
            if (results.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
                if (foreground) start.run() else reconnect = true
            } else emit("error",obj("token" to openToken,"message" to "Camera permission is required. Allow Camera in Android settings and try again."))
        }
    }
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (presenting) emit("back",true) else super.onBackPressed()
    }
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (calibrating && (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP || event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN)) {
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0)
                emit("key",if (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP) "missed" else "reject")
            return true
        }
        return super.dispatchKeyEvent(event)
    }
    override fun onResume() {
        super.onResume(); displayRotation = currentRotation(); foreground = true; web.onResume()
        if (reconnect) { reconnect = false; emit("reconnect",true) }
    }
    override fun onStop() {
        super.onStop(); foreground = false
        cast.discover(false)
        if (openToken >= 0 && permissionStart == null) {
            reconnect = true
            capture.post { camera.stop(); resetTracking() }
        }
    }
    override fun onConfigurationChanged(next: Configuration) {
        super.onConfigurationChanged(next)
        // A fold may also change the logical camera's SENSOR_ORIENTATION at the same rotation.
        updateDisplay(true)
    }
    override fun onDestroy() {
        getSystemService(DisplayManager::class.java)?.unregisterDisplayListener(displays)
        previewView.visibility = View.INVISIBLE
        capture.post { camera.close(); resetTracking(); store.close(); thread.quitSafely() }
        cast.close()
        pictureSession(false); pictureIO.shutdown()
        setCalibration(false); log.close(); rewindIO.shutdown()
        tts?.shutdown(); tts = null
        finishZip(false); web.removeJavascriptInterface("FieldlineCamera"); web.destroy(); super.onDestroy()
    }
}
private fun JSONObject.optionalDouble(key: String) = if (isNull(key)) null else getDouble(key)
