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
    private val probeHistory = mutableListOf<String>()
    private var probePlan = ModeProbe(emptyList())
    private var requestRevision = 0
    private var requestedUs = 0
    private var transfers = TransferCount()
    private var sensorExposure: Long? = null
    private var sensorIso: Int? = null
    private var autoExposure = 0L
    private var autoIso = 0
    private var manual = false
    private var manualRejected = false

    private fun profile(id: String): CameraProfile {
        val c = manager.getCameraCharacteristics(id)
        val map = c[C.SCALER_STREAM_CONFIGURATION_MAP]
        val capabilities = c[C.REQUEST_AVAILABLE_CAPABILITIES]
        val fast = mutableListOf<Mode>()
        if (map != null && capabilities?.contains(C.REQUEST_AVAILABLE_CAPABILITIES_CONSTRAINED_HIGH_SPEED_VIDEO) == true) {
            for (size in map.highSpeedVideoSizes) for (range in map.getHighSpeedVideoFpsRangesFor(size))
                fast.add(Mode(true,size.width,size.height,range.lower,range.upper))
        }
        val sizes = map?.getOutputSizes(SurfaceTexture::class.java).orEmpty().map {
            StreamSize(it.width,it.height,requireNotNull(map).getOutputMinFrameDuration(SurfaceTexture::class.java,it))
        }
        val facing = when (c[C.LENS_FACING]) {
            C.LENS_FACING_BACK -> "Rear"
            C.LENS_FACING_FRONT -> "Front"
            else -> "External"
        }
        val diagonal = c[C.SENSOR_INFO_PHYSICAL_SIZE]?.let { kotlin.math.hypot(it.width.toDouble(),it.height.toDouble()) }
        return CameraProfile(id,facing,c[C.LENS_INFO_AVAILABLE_FOCAL_LENGTHS]?.toList().orEmpty(),diagonal,
            capabilities?.contains(C.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA),c.physicalCameraIds,
            fast,c[C.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES].orEmpty().map { it.lower to it.upper },sizes)
    }
    private fun profiles() = manager.cameraIdList.map(::profile)
    fun cameras(): JSONArray {
        val cameras = profiles()
        val best = bestCamera(cameras)
        return JSONArray(cameras.map { camera ->
            val highSpeed = camera.highSpeed.groupBy { "${it.width}×${it.height}" }.map { (size,modes) ->
                "$size " + modes.joinToString(" ") { "[${it.low},${it.fps}]" }
            }
            obj("id" to camera.id,"label" to camera.label,"best" to (camera.id == best?.id),
                "facing" to camera.facing,"focal" to camera.focalLengths.joinToString(", "),
                "type" to when (camera.logical) {
                    true -> if (camera.physicalIds.isEmpty()) "Logical" else "Logical (${camera.physicalIds.sorted().joinToString(", ")})"
                    false -> "Physical"
                    null -> "—"
                },
                "highSpeed" to highSpeed.joinToString(" · "),
                "ae" to camera.aeRanges.joinToString(" ") { "[${it.first},${it.second}]" },
                "preferred" to camera.preferred?.description())
        })
    }
    @SuppressLint("MissingPermission")
    fun start(id: String, exposure: Int) {
        stop()
        val token = epoch
        requestedUs = exposure
        try {
            val camera = if (id.isEmpty()) requireNotNull(bestCamera(profiles())) { "No compatible camera output" } else profile(id)
            info = manager.getCameraCharacteristics(camera.id)
            probeHistory.clear()
            probePlan = ModeProbe(probeModes(camera.modes))
            manager.openCamera(camera.id,object : CameraDevice.StateCallback() {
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
        gl?.close(); gl = null
        decoder.queue.clear()
    }
    fun stop() { epoch++; clearSession(); device?.close(); device = null }
    fun close() { stop(); decoder.shutdownNow() }
    fun setPreview(surface: Surface?, detached: () -> Unit = {}) {
        previewWindow = surface
        gl?.setPreview(surface,detached) ?: detached()
    }
    fun refine(request: ThrowRequest, clockOffset: Double) {
        if (probePlan.current?.replay != true) return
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
    private fun probe(reason: String) {
        clearSession()
        val d = device ?: return
        val mode = probePlan.next() ?: return fail(reason)
        val current = attempt
        val front = info[C.LENS_FACING] == C.LENS_FACING_FRONT
        orientation = FrameOrientation.fromDisplay(requireNotNull(info[C.SENSOR_ORIENTATION]),rotation(),front)
        val decoded = mode.path == OutputPath.DECODED_RECORDING
        transfers = TransferCount(decoded)
        val probeRate = DeliveryRate()
        val delivery = DeliveryRate()
        var previous: Long? = null
        var estimatedDrops = 0L
        var offset = 0.0
        var lastArrival = clockMs()
        var announced = false
        var retrying = false
        autoExposure = 0; autoIso = 0; manual = false; manualRejected = false
        sensorExposure = null; sensorIso = null
        fun retry(message: String) {
            handler.post {
                if (current == attempt) {
                    probeHistory.add("${mode.description()} · $message")
                    probe(message)
                }
            }
        }
        try {
            val output = GlFrames(mode,orientation,handler,{ ns,w,h,pixels ->
                if (current == attempt && !retrying) {
                    lastArrival = clockMs()
                    val prior = previous
                    if (prior == null) {
                        offset = lastArrival-ns/1e6
                        sensorOffsetMs = offset
                    } else {
                        val interval = (ns-prior)/1e9
                        estimatedDrops += ((interval*mode.fps).roundToLong()-1).coerceAtLeast(0)
                    }
                    previous = ns
                    if (!announced) probeRate.completed(SystemClock.elapsedRealtimeNanos())
                    if (!announced && (probePlan.retryBest || probeRate.elapsedNs >= 750_000_000)) {
                        val measured = probeRate.fps
                        // Each surface has its own cadence. Let the codec warm up before probing it.
                        if (mode.replay && requireNotNull(encoder).measuredFps() < 200) {
                            if (probeRate.elapsedNs < 2_000_000_000) return@GlFrames
                            retrying = true
                            retry("Replay output is rate limited")
                        } else if (!probePlan.accepts(minOf(measured,transfers.sensorFps ?: measured))) {
                            retrying = true
                            retry("Sensor ${transfers.sensorFps?.roundToInt() ?: "—"} fps · Pipeline ${measured.roundToInt()} fps")
                        } else {
                            announced = true
                            ready(obj("id" to d.id,"rotation" to orientation.degrees,"width" to w,"height" to h,
                                "captureWidth" to orientation.uprightWidth(mode.width,mode.height),
                                "captureHeight" to orientation.uprightHeight(mode.width,mode.height),
                                "mode" to if (mode.highSpeed) "High-speed" else "Regular",
                                "fps" to mode.fps,"low" to mode.low,"chosen" to mode.description(),"probes" to probeHistory.joinToString("\n")))
                        }
                    }
                    if (announced) {
                        frame(ns/1e6+offset,w,h,pixels)
                        transfers.delivered(ns)
                        delivery.completed(SystemClock.elapsedRealtimeNanos())
                    }
                    if (announced && delivery.elapsedNs >= 1_000_000_000) {
                        stats(obj("sensorFps" to transfers.sensorFps,"measured" to delivery.fps,"estimatedDrops" to !transfers.matched,
                            "dropped" to if (transfers.matched) transfers.dropped else estimatedDrops,
                            "exposureUs" to sensorExposure?.div(1000.0),"iso" to sensorIso,"manual" to manual),pixels,w,h)
                        delivery.reset()
                    }
                }
            }, { retry(it.message ?: "Frame failed") },previewState)
            gl = output
            if (mode.path != OutputPath.PREVIEW) {
                encoder = ThrowEncoder(mode,if (decoded) output.surface else null,::retry)
            }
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
            val outputs = targets(mode).map {
                OutputConfiguration(it).apply {
                    if (Build.VERSION.SDK_INT >= 33) {
                        setTimestampBase(OutputConfiguration.TIMESTAMP_BASE_SENSOR)
                        if (encoder != null) setMirrorMode(OutputConfiguration.MIRROR_MODE_NONE)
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
        val next = if (us <= 0) 0 else us.coerceIn(50,33333)
        if (requestedUs == next) return
        requestedUs = next
        val mode = probePlan.current
        if (session != null && mode != null && !mode.highSpeed) {
            manualRejected = false
            if (next > 0) applyManual(mode)
            else if (manual) {
                autoExposure = 0; autoIso = 0
                manual = false
                try { repeatRequest(mode) } catch (e: Exception) { probe(e.message ?: "Exposure request rejected") }
            }
        }
    }
    private fun applyManual(mode: Mode) {
        if (requestedUs <= 0 || manualRejected || autoExposure <= 0 || autoIso <= 0) return
        if (info[C.REQUEST_AVAILABLE_CAPABILITIES]?.contains(C.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR) != true ||
            info[C.SENSOR_INFO_EXPOSURE_TIME_RANGE] == null || info[C.SENSOR_INFO_SENSITIVITY_RANGE] == null) return
        manual = true
        try { repeatRequest(mode) } catch (e: Exception) { revertToAuto(mode) }
    }
    private fun revertToAuto(mode: Mode) {
        manual = false; manualRejected = true
        try { repeatRequest(mode) } catch (e: Exception) { probe(e.message ?: "Exposure request rejected") }
    }
    private fun targets(mode: Mode) = listOfNotNull(
        if (mode.path == OutputPath.DECODED_RECORDING) null else gl?.surface, encoder?.surface
    )

    private fun repeatRequest(mode: Mode) {
        val s = session ?: return
        val builder = requireNotNull(device).createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
        targets(mode).forEach(builder::addTarget)
        if (Build.VERSION.SDK_INT >= 31 &&
            info[C.SCALER_AVAILABLE_ROTATE_AND_CROP_MODES]?.contains(R.SCALER_ROTATE_AND_CROP_NONE) == true) {
            builder.set(R.SCALER_ROTATE_AND_CROP,R.SCALER_ROTATE_AND_CROP_NONE)
        }
        // With AE enabled Camera2 enforces the shutter ceiling via the fixed frame period.
        builder.set(R.CONTROL_AE_TARGET_FPS_RANGE,Range(mode.low,mode.fps))
        builder.set(R.CONTROL_AE_MODE,R.CONTROL_AE_MODE_ON)
        if (manual) {
            val duration = 1_000_000_000L/mode.fps
            val exposure = requireNotNull(info[C.SENSOR_INFO_EXPOSURE_TIME_RANGE]).clamp(minOf(requestedUs*1000L,duration))
            val iso = requireNotNull(info[C.SENSOR_INFO_SENSITIVITY_RANGE]).clamp((autoIso*autoExposure.toDouble()/exposure).roundToInt())
            builder.set(R.CONTROL_AE_MODE,R.CONTROL_AE_MODE_OFF); builder.set(R.SENSOR_EXPOSURE_TIME,exposure)
            builder.set(R.SENSOR_FRAME_DURATION,duration); builder.set(R.SENSOR_SENSITIVITY,iso)
        }
        val request = builder.build()
        val revision = ++requestRevision
        val manualRequest = manual
        var meterFrames = 0
        val callback = object : CameraCaptureSession.CaptureCallback() {
            override fun onCaptureCompleted(cs: CameraCaptureSession, req: CaptureRequest, result: TotalCaptureResult) {
                if (cs !== session) return
                result[CaptureResult.SENSOR_TIMESTAMP]?.let { transfers.capture(it,result.frameNumber) }
                sensorExposure = result[CaptureResult.SENSOR_EXPOSURE_TIME]; sensorIso = result[CaptureResult.SENSOR_SENSITIVITY]
                if (revision == requestRevision && !mode.highSpeed && !manual && !manualRejected && requestedUs > 0 && !manualRequest && ++meterFrames >= 8 &&
                    (meterFrames >= 30 || result[CaptureResult.CONTROL_AE_STATE] == CaptureResult.CONTROL_AE_STATE_CONVERGED)) {
                    autoExposure = sensorExposure ?: 0; autoIso = sensorIso ?: 0
                    applyManual(mode)
                }
            }
            override fun onCaptureFailed(cs: CameraCaptureSession, req: CaptureRequest, failure: CaptureFailure) {
                if (cs === session && revision == requestRevision && manualRequest && !manualRejected) revertToAuto(mode)
            }
        }
        if (s is CameraConstrainedHighSpeedCaptureSession) s.setRepeatingBurst(s.createHighSpeedRequestList(request),callback,handler)
        else s.setRepeatingRequest(request,callback,handler)
    }
}
