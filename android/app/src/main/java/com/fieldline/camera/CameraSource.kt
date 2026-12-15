package com.fieldline.camera

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.SurfaceTexture
import android.hardware.camera2.*
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraCharacteristics as C
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureRequest as R
import android.os.Handler
import android.os.Build
import android.os.SystemClock
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.util.Range
import android.view.Surface
import java.util.concurrent.Executor
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.RejectedExecutionException
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt
import kotlin.math.roundToLong

internal fun clockMs() = SystemClock.elapsedRealtimeNanos()/1e6

/** All session transitions, GL operations and analysis run on the capture looper. */
internal class CameraSource(context: Context, private val handler: Handler,
    private val rotation: () -> Int, private val ready: (JSONObject) -> Unit,
    private val frame: (Double,Int,Int,ByteArray) -> Unit,
    private val stats: (JSONObject,ByteArray,Int,Int) -> Unit, private val error: (String) -> Unit,
    private val previewState: (Boolean) -> Unit, private val refined: (JSONObject) -> Unit) {
    private val manager = requireNotNull(context.getSystemService(CameraManager::class.java))
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var gl: GlFrames? = null
    private var previewWindow: Surface? = null
    private var encoder: ThrowEncoder? = null
    private var orientation = FrameOrientation(0,false)
    private var sensorOffsetMs = 0.0
    private val decoder = ThreadPoolExecutor(1,1,0L,TimeUnit.MILLISECONDS,ArrayBlockingQueue<Runnable>(2))
    private var epoch = 0
    @Volatile private var attempt = 0
    private lateinit var info: CameraCharacteristics
    private var probePlan = ModeProbe(emptyList())
    private var requestedUs = 1000
    private var transfers = TransferCount()
    private var sensorExposure: Long? = null
    private var sensorIso: Int? = null
    private var autoExposure = 0L
    private var autoIso = 0
    private var manual = false
    private var manualRejected = false
    private var producing = false

    fun cameras(): JSONArray {
        val list = JSONArray()
        for (id in manager.cameraIdList) {
            val facing = manager.getCameraCharacteristics(id)[C.LENS_FACING]
            val label = when(facing) { C.LENS_FACING_BACK -> "Rear"; C.LENS_FACING_FRONT -> "Front"; else -> "External" }
            list.put(obj("id" to id,"label" to "$label camera $id"))
        }
        return list
    }
    private fun modes(): List<Mode> {
        val map = requireNotNull(info[C.SCALER_STREAM_CONFIGURATION_MAP])
        val fast = mutableListOf<Mode>()
        if (info[C.REQUEST_AVAILABLE_CAPABILITIES]?.contains(C.REQUEST_AVAILABLE_CAPABILITIES_CONSTRAINED_HIGH_SPEED_VIDEO) == true) {
            for (size in map.highSpeedVideoSizes) for (range in map.getHighSpeedVideoFpsRangesFor(size))
                fast.add(Mode(true,size.width,size.height,range.lower,range.upper))
        }
        val ranges = info[C.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES].orEmpty().map { it.lower to it.upper }
        val sizes = map.getOutputSizes(SurfaceTexture::class.java).orEmpty().map {
            StreamSize(it.width,it.height,map.getOutputMinFrameDuration(SurfaceTexture::class.java,it))
        }
        return captureModes(fast,ranges,sizes)
    }
    @SuppressLint("MissingPermission")
    fun start(id: String, exposure: Int) {
        stop()
        val token = epoch
        requestedUs = exposure
        try {
            val ids = manager.cameraIdList
            val selected = if (id.isNotEmpty()) id else {
                // Prefer a rear camera advertising the fastest transfer mode.
                ids.filter { manager.getCameraCharacteristics(it)[C.LENS_FACING] == C.LENS_FACING_BACK }
                    .maxByOrNull { info = manager.getCameraCharacteristics(it); modes().firstOrNull()?.fps ?: 0 }
                    ?: ids.first()
            }
            info = manager.getCameraCharacteristics(selected)
            probePlan = ModeProbe(modes())
            manager.openCamera(selected,object : CameraDevice.StateCallback() {
                override fun onOpened(d: CameraDevice) {
                    if (token != epoch) { d.close(); return }
                    device = d; probe("No compatible camera output")
                }
                override fun onDisconnected(d: CameraDevice) { d.close(); if (token == epoch) fail("Camera disconnected") }
                override fun onError(d: CameraDevice, code: Int) { d.close(); if (token == epoch) fail("Camera error $code") }
            },handler)
        } catch (e: Exception) { fail(e.message ?: "Could not open camera") }
    }
    private fun fail(reason: String) { stop(); error(reason) }
    private fun clearSession() {
        attempt++
        session?.close(); session = null
        encoder?.close(); encoder = null
        gl?.close(); gl = null; producing = false
        decoder.queue.clear()
    }
    fun stop() { epoch++; clearSession(); device?.close(); device = null }
    fun close() { stop(); decoder.shutdownNow() }
    fun setPreview(surface: Surface?, detached: () -> Unit = {}) {
        previewWindow = surface
        gl?.setPreview(surface,detached) ?: detached()
    }
    fun refine(request: ThrowRequest, clockOffset: Double) {
        val source = encoder ?: return
        val output = gl ?: return
        val width = output.width
        val height = output.height
        val liveOffset = sensorOffsetMs + clockOffset
        val liveUs = request.live.map { ((it.time-liveOffset)*1000).roundToLong() }
        val sleepUs = if (Build.VERSION.SDK_INT < 33) (SystemClock.elapsedRealtimeNanos()-System.nanoTime())/1000 else 0L
        val end = ((request.anchor-liveOffset)*1000).roundToLong()
        val start = end-3_000_000
        val axes = orientation
        val token = attempt
        val deadline = clockMs()+500
        fun snapshot() {
            if (attempt != token) return
            val shift = source.clockShiftUs(liveUs,sleepUs)
            val window = shift?.let { source.window(start-it,end-it) }
            if (window == null || shift == null) {
                if (clockMs() < deadline) handler.postDelayed({ snapshot() },20)
                return
            }
            try {
                decoder.execute {
                    try {
                        val result = decodeThrow(window,request,liveOffset+shift/1000.0,axes,width,height) { attempt == token }
                        if (result != null) handler.post { if (attempt == token) refined(result) }
                    } catch (e: Exception) { android.util.Log.w("Fieldline","Throw decode failed",e) }
                }
            } catch (_: RejectedExecutionException) { /* Keep the live estimate under load. */ }
        }
        snapshot()
    }
    private fun probe(reason: String, previewOnly: Mode? = null) {
        clearSession()
        val d = device ?: return
        val mode = previewOnly ?: probePlan.next() ?: return fail(reason)
        val current = attempt
        val front = info[C.LENS_FACING] == C.LENS_FACING_FRONT
        orientation = FrameOrientation.fromDisplay(requireNotNull(info[C.SENSOR_ORIENTATION]),rotation(),front)
        val dual = previewOnly == null && !probePlan.retryBest && mode.highSpeed && mode.fps == 240
        transfers = TransferCount()
        var previous = 0L; var first = 0L; var count = 0; var estimatedDrops = 0L; var offset = 0.0
        var lastArrival = clockMs()
        var announced = false
        var retrying = false
        autoExposure = 0; autoIso = 0; manual = false; manualRejected = false
        sensorExposure = null; sensorIso = null
        fun retry(message: String) { handler.post { if (current == attempt) probe(message,if (dual) mode else null) } }
        try {
            if (dual) encoder = ThrowEncoder(mode,::retry)
            val output = GlFrames(mode,orientation,handler,{ ns,w,h,pixels ->
                if (current == attempt && !retrying) {
                    lastArrival = clockMs()
                    transfers.delivered(ns)
                    if (!producing) {
                        producing = true; first = ns; offset = lastArrival-ns/1e6
                        sensorOffsetMs = offset
                    } else {
                        count++
                        val interval = (ns-previous)/1e9
                        estimatedDrops += ((interval*mode.fps).roundToLong()-1).coerceAtLeast(0)
                    }
                    previous = ns
                    if (!announced && (!mode.highSpeed || probePlan.retryBest || ns-first >= 750_000_000)) {
                        val measured = if (count == 0) 0.0 else count*1e9/(ns-first)
                        // Each surface has its own cadence. Let the codec warm up before probing it.
                        val accepted = if (dual) {
                            val encodedRate = requireNotNull(encoder).measuredFps()
                            if (encodedRate < 200 && ns-first < 2_000_000_000) return@GlFrames
                            encodedRate >= 200
                        } else probePlan.accepts(measured)
                        if (!accepted) {
                            retrying = true
                            retry("High-speed output is rate limited")
                        } else {
                            announced = true
                            ready(obj("id" to d.id,"rotation" to orientation.degrees,"width" to w,"height" to h,
                                "captureWidth" to orientation.uprightWidth(mode.width,mode.height),
                                "captureHeight" to orientation.uprightHeight(mode.width,mode.height),
                                "mode" to if (mode.highSpeed) "High-speed" else "Regular",
                                "fps" to mode.fps,"low" to mode.low))
                        }
                    }
                    if (announced) frame(ns/1e6+offset,w,h,pixels)
                    if (announced && ns-first >= 1_000_000_000) {
                        stats(obj("measured" to count*1e9/(ns-first),"estimatedDrops" to !transfers.matched,
                            "dropped" to if (transfers.matched) transfers.dropped else estimatedDrops,
                            "exposureUs" to sensorExposure?.div(1000.0),"iso" to sensorIso,"manual" to manual),pixels,w,h)
                        count = 0; first = ns
                    }
                }
            }, { retry(it.message ?: "Frame failed") },previewState)
            gl = output
            output.setPreview(previewWindow)
            val state = object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(s: CameraCaptureSession) {
                    if (current != attempt) { s.close(); return }
                    session = s
                    try { repeatRequest(mode) } catch (e: Exception) { retry(e.message ?: "Request rejected") }
                }
                override fun onConfigureFailed(s: CameraCaptureSession) { s.close(); retry("Camera rejected the output configuration") }
            }
            val type = if (mode.highSpeed) SessionConfiguration.SESSION_HIGH_SPEED else SessionConfiguration.SESSION_REGULAR
            val outputs = listOfNotNull(output.surface,encoder?.surface).map {
                OutputConfiguration(it).apply {
                    if (dual && Build.VERSION.SDK_INT >= 33) {
                        setTimestampBase(OutputConfiguration.TIMESTAMP_BASE_SENSOR)
                        setMirrorMode(OutputConfiguration.MIRROR_MODE_NONE)
                    }
                }
            }
            val sessionConfig = SessionConfiguration(type,outputs,Executor { handler.post(it) },state)
            // Some devices select the sensor operating mode during stream configuration.
            sessionConfig.sessionParameters = d.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                set(R.CONTROL_AE_TARGET_FPS_RANGE,Range(mode.low,mode.fps))
            }.build()
            d.createCaptureSession(sessionConfig)
            fun checkFrames() {
                if (current != attempt) return
                if (clockMs()-lastArrival >= 3000) retry("Camera stopped delivering frames")
                else handler.postDelayed({ checkFrames() },3000)
            }
            handler.postDelayed({ checkFrames() },3100)
        } catch (e: Exception) { retry(e.message ?: "Could not configure camera") }
    }
    fun exposure(us: Int) {
        requestedUs = us.coerceIn(50,33333)
        val mode = probePlan.current
        if (session != null && mode != null && !mode.highSpeed) applyManual(mode)
    }
    private fun applyManual(mode: Mode) {
        if (manualRejected || autoExposure <= 0 || autoIso <= 0) return
        if (info[C.REQUEST_AVAILABLE_CAPABILITIES]?.contains(C.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR) != true ||
            info[C.SENSOR_INFO_EXPOSURE_TIME_RANGE] == null || info[C.SENSOR_INFO_SENSITIVITY_RANGE] == null) return
        manual = true
        try { repeatRequest(mode) } catch (e: Exception) { revertToAuto(mode) }
    }
    private fun revertToAuto(mode: Mode) {
        manual = false; manualRejected = true
        try { repeatRequest(mode) } catch (e: Exception) { probe(e.message ?: "Exposure request rejected") }
    }
    private fun repeatRequest(mode: Mode) {
        val s = session ?: return
        val builder = requireNotNull(device).createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
        builder.addTarget(requireNotNull(gl).surface)
        encoder?.surface?.let { builder.addTarget(it) }
        if (Build.VERSION.SDK_INT >= 31 &&
            info[C.SCALER_AVAILABLE_ROTATE_AND_CROP_MODES]?.contains(R.SCALER_ROTATE_AND_CROP_NONE) == true) {
            builder.set(R.SCALER_ROTATE_AND_CROP,R.SCALER_ROTATE_AND_CROP_NONE)
        }
        builder.set(R.CONTROL_AE_TARGET_FPS_RANGE,Range(mode.low,mode.fps))
        if (manual) {
            val duration = 1_000_000_000L/mode.fps
            val exposure = requireNotNull(info[C.SENSOR_INFO_EXPOSURE_TIME_RANGE]).clamp(minOf(requestedUs*1000L,duration))
            val iso = requireNotNull(info[C.SENSOR_INFO_SENSITIVITY_RANGE]).clamp((autoIso*autoExposure.toDouble()/exposure).roundToInt())
            builder.set(R.CONTROL_AE_MODE,R.CONTROL_AE_MODE_OFF); builder.set(R.SENSOR_EXPOSURE_TIME,exposure)
            builder.set(R.SENSOR_FRAME_DURATION,duration); builder.set(R.SENSOR_SENSITIVITY,iso)
        }
        val request = builder.build()
        val manualRequest = manual
        var meterFrames = 0
        val callback = object : CameraCaptureSession.CaptureCallback() {
            override fun onCaptureCompleted(cs: CameraCaptureSession, req: CaptureRequest, result: TotalCaptureResult) {
                if (cs !== session) return
                result[CaptureResult.SENSOR_TIMESTAMP]?.let { transfers.capture(it,result.frameNumber) }
                sensorExposure = result[CaptureResult.SENSOR_EXPOSURE_TIME]; sensorIso = result[CaptureResult.SENSOR_SENSITIVITY]
                if (!mode.highSpeed && !manual && !manualRejected && !manualRequest && ++meterFrames >= 8 &&
                    (meterFrames == 30 || result[CaptureResult.CONTROL_AE_STATE] == CaptureResult.CONTROL_AE_STATE_CONVERGED)) {
                    autoExposure = sensorExposure ?: 0; autoIso = sensorIso ?: 0
                    applyManual(mode)
                }
            }
            override fun onCaptureFailed(cs: CameraCaptureSession, req: CaptureRequest, failure: CaptureFailure) {
                if (cs === session && manualRequest && !manualRejected) revertToAuto(mode)
            }
        }
        if (s is CameraConstrainedHighSpeedCaptureSession) s.setRepeatingBurst(s.createHighSpeedRequestList(request),callback,handler)
        else s.setRepeatingRequest(request,callback,handler)
    }
}
