package com.fieldline.camera

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.*

internal fun obj(vararg fields: Pair<String, Any?>) = JSONObject().apply {
    for ((key, value) in fields) put(key, value ?: JSONObject.NULL)
}
internal fun JSONArray.doubles() = DoubleArray(length()) { getDouble(it) }
internal data class Point(val x: Double, val y: Double) {
    fun json() = obj("x" to x, "y" to y)
    fun distance(p: Point) = hypot(x-p.x, y-p.y)
}
internal fun project(m: DoubleArray, p: Point): Point {
    val scale = m[6]*p.x + m[7]*p.y + 1
    return Point((m[0]*p.x + m[1]*p.y + m[2])/scale, (m[3]*p.x + m[4]*p.y + m[5])/scale)
}
internal fun hue(r: Int, g: Int, b: Int): Double? {
    val peak = maxOf(r,g,b)
    val delta = (peak - minOf(r,g,b)).toDouble()
    if (delta < 12 || delta < peak*.16) return null
    val sector = when (peak) { r -> (g-b)/delta; g -> 2+(b-r)/delta; else -> 4+(r-g)/delta }
    return (360 + 60*sector) % 360
}
internal data class Box(val x: Double, val y: Double, val width: Double, val height: Double) {
    fun json() = JSONArray().put(x).put(y).put(width).put(height)
}
// Keep rejected blobs compact in the ring. Serialize them on the archive writer thread.
internal data class Candidate(val centroid: Point, val count: Int, val area: Double, val box: Box,
                             val hueScore: Double?, var reason: String?, val minor: Double, val xyz: DoubleArray?) {
    fun json() = obj("centroid" to centroid.json(),"areaPixels" to count,"area" to area,"box" to box.json(),
        "hueScore" to hueScore,"accepted" to (reason == null),"reason" to reason,
        "minorAxisPx" to minor,"position3D" to xyz?.let(::xyzJson))
}
internal fun List<Candidate>.candidateJson() = JSONArray(map { it.json() })
internal data class Ball(val point: Point, val centroid: Point, val area: Double,
                         val box: Box, val minorAxis: Double, val xyz: DoubleArray?,
                         val ends: Pair<Point,Point>?) {
    fun json() = point.json().apply {
        put("centroid",centroid.json()); put("area",area); put("box",box.json()); put("minorAxisPx",minorAxis)
        put("position3D", xyz?.let(::xyzJson) ?: JSONObject.NULL)
        ends?.let { put("ends", JSONArray().put(it.first.json()).put(it.second.json())) }
    }
}
private fun xyzJson(p: DoubleArray) = obj("x" to p[0], "y" to p[1], "z" to p[2])

private const val sceneShare = 0.15
private const val maxBlobs = 3
private const val swingRate = 0.1
private const val swingGain = 2.0

internal class Detector(val w: Int, val h: Int, config: JSONObject) {
    private val settings = config.getJSONObject("settings")
    private val matrix = config.getJSONArray("matrix").doubles()
    private val threshold = settings.getDouble("threshold")
    private val blend = settings.getDouble("backgroundRate")
    private val minArea = settings.getDouble("minArea")
    private val maxArea = settings.getDouble("maxArea")
    private val minElongation = settings.getDouble("minElongation")
    private val maxElongation = settings.getDouble("maxElongation")
    private val tolerance = settings.getDouble("hueTolerance")
    private val color = config.optDouble("color",Double.NaN)
    private val projector = config.optBoolean("projector")
    private val camera = config.optJSONObject("camera")
    private val diameter = when(settings.getString("ballType")) {
        "football" -> 6.7; "baseball" -> 2.9; "softball" -> 3.8; else -> settings.getDouble("foamDiameter")
    }
    private val n = w*h
    private val background = FloatArray(n*3)
    private val swing = FloatArray(3*n)
    private val last = IntArray(3*n)
    private val mask = ByteArray(n)
    private val queue = IntArray(n)
    private val affinity = if (color.isFinite()) FloatArray(n) else null
    private val inside = BooleanArray(n) {
        val p = project(matrix,Point((it%w+.5)/w,(it/w+.5)/h))
        p.x in 0.0..1.0 && p.y in 0.0..1.0
    }
    private val targetPixels = max(1,inside.count { it })
    private var ready = false
    private var frames = 0

    fun detect(rgba: ByteArray, prior: Point?, reset: Boolean, candidates: MutableList<Candidate>): Ball? {
        val learn = !ready || reset
        val rate = if (learn) 1.0 else blend
        var changed = 0
        val swingStep = if (frames > 0) max(swingRate,1.0/(frames+3)) else 0.0
        for (i in 0 until n) {
            val s = i*4
            val r = rgba[s].toInt() and 255
            val g = rgba[s+1].toInt() and 255
            val b = rgba[s+2].toInt() and 255
            val d = i*3
            val dr = r-background[d].toDouble()
            val dg = g-background[d+1].toDouble()
            val db = b-background[d+2].toDouble()
            val moving = !learn && (abs(dr) >= threshold+swingGain*swing[d] ||
                abs(dg) >= threshold+swingGain*swing[d+1] || abs(db) >= threshold+swingGain*swing[d+2])
            if (swingStep != 0.0) {
                swing[d] = (swing[d] + swingStep*(abs(r-last[d]) - swing[d].toDouble())).toFloat()
                swing[d+1] = (swing[d+1] + swingStep*(abs(g-last[d+1]) - swing[d+1].toDouble())).toFloat()
                swing[d+2] = (swing[d+2] + swingStep*(abs(b-last[d+2]) - swing[d+2].toDouble())).toFloat()
            }
            last[d] = r; last[d+1] = g; last[d+2] = b
            background[d] = (background[d]+rate*dr).toFloat()
            background[d+1] = (background[d+1]+rate*dg).toFloat()
            background[d+2] = (background[d+2]+rate*db).toFloat()
            if (!moving) continue
            if (inside[i]) changed++
            var region = if (projector || inside[i]) 1 else 2
            if (affinity != null) {
                val hue = hue(r,g,b)
                val diff = abs((hue ?: 0.0)-color)
                val degrees = min(diff,360-diff)
                affinity[i] = if (hue == null) 0f else (1-degrees/180).toFloat()
                if (hue == null || degrees > tolerance) region += 2
            }
            mask[i] = region.toByte()
        }
        ready = true
        frames++
        val sceneChanged = changed > sceneShare*targetPixels
        if (sceneChanged) {
            for (i in 0 until n) {
                for (c in 0 until 3) background[3*i+c] = (rgba[4*i+c].toInt() and 255).toFloat()
            }
        }
        val firstCandidate = candidates.size
        var accepted = 0
        var best: Ball? = null
        var bestScore = Double.NEGATIVE_INFINITY
        for (seed in mask.indices) {
            val region = mask[seed]
            if (region.toInt() == 0) continue
            var count = 1
            var head = 0
            queue[0] = seed
            mask[seed] = 0
            var sx = 0.0; var sy = 0.0; var xx = 0.0; var yy = 0.0; var xy = 0.0
            var left = w; var right = 0; var top = h; var bottom = 0
            var hueSum = 0.0
            while (head < count) {
                val i = queue[head++]; val x = i%w; val y = i/w
                sx += x; sy += y; xx += x*x; yy += y*y; xy += x*y
                left = min(left,x); right = max(right,x); top = min(top,y); bottom = max(bottom,y)
                if (affinity != null) hueSum += affinity[i]
                if (x > 0 && mask[i-1] == region) { mask[i-1] = 0; queue[count++] = i-1 }
                if (x+1 < w && mask[i+1] == region) { mask[i+1] = 0; queue[count++] = i+1 }
                if (y > 0 && mask[i-w] == region) { mask[i-w] = 0; queue[count++] = i-w }
                if (y+1 < h && mask[i+w] == region) { mask[i+w] = 0; queue[count++] = i+w }
            }
            val cx = sx/count; val cy = sy/count
            val a = xx/count-cx*cx; val b = yy/count-cy*cy; val c = xy/count-cx*cy
            val spread = hypot(a-b,2*c)
            val minor = 4*sqrt(max(0.0,(a+b-spread)/2)+1.0/12)
            val elongation = sqrt((a+b+spread+1.0/6)/(a+b-spread+1.0/6))
            val area = count.toDouble()/targetPixels
            val reason = when {
                region.toInt()%2 == 0 -> "outside target"
                area < minArea -> "too small"
                area > maxArea -> "too large"
                elongation < minElongation || elongation > maxElongation+.00001 -> "shape"
                region > 2 -> "hue"
                sceneChanged -> "scene change"
                else -> null
            }
            val centroid = Point((cx+.5)/w,(cy+.5)/h)
            val box = Box(left.toDouble()/w,top.toDouble()/h,(right-left+1.0)/w,(bottom-top+1.0)/h)
            val xyz = if (camera != null && reason == null) {
                val focal = camera.getDouble("focalPx")
                val imageWidth = camera.getDouble("imageWidth")
                val z = focal*w/imageWidth*diameter/minor
                doubleArrayOf((centroid.x-.5)*imageWidth*z/focal,
                    (centroid.y-.5)*camera.getDouble("imageHeight")*z/focal,z)
            } else null
            candidates.add(Candidate(centroid,count,area,box,if (affinity == null) null else hueSum/count,
                reason,minor,xyz))
            if (reason != null) continue
            accepted++
            val score = if (prior == null) area else sqrt(area)/(.025+centroid.distance(prior))
            if (score <= bestScore) continue
            bestScore = score
            var point = centroid
            var ends: Pair<Point,Point>? = null
            if (elongation >= 2.6) {
                val angle = .5*atan2(2*c,a-b)
                val ax = cos(angle); val ay = sin(angle)
                var lo = Double.POSITIVE_INFINITY; var hi = Double.NEGATIVE_INFINITY
                for (j in 0 until count) {
                    val p = queue[j]
                    val along = (p%w-cx)*ax+(p/w-cy)*ay
                    lo = min(lo,along); hi = max(hi,along)
                }
                fun end(t: Double) = Point(centroid.x+t*ax/w,centroid.y+t*ay/h)
                ends = end(lo) to end(hi)
                if (prior != null) {
                    val direction = (centroid.x-prior.x)*w*ax+(centroid.y-prior.y)*h*ay
                    if (direction != 0.0) point = if (direction > 0) ends.second else ends.first
                }
            }
            best = Ball(point,centroid,area,box,minor,xyz,ends)
        }
        if (accepted > maxBlobs) {
            for (i in firstCandidate until candidates.size) {
                if (candidates[i].reason == null) candidates[i].reason = "scene change"
            }
            return null
        }
        return best
    }
}

internal data class Sample(var p: Point, val time: Double, val area: Double?, val xyz: DoubleArray? = null,
                           val centroid: Point? = null) {
    fun json() = p.json().apply {
        put("time",time); put("area",area ?: JSONObject.NULL)
        xyz?.let { put("position3D",xyzJson(it)) }; centroid?.let { put("centroid",it.json()) }
    }
}
private const val areaWindow = 2
private const val traceSpan = 25
private const val traceSpeed = 0.5
private const val tracePace = 4
internal class Tracker(private val cooldown: Double, private val matrix: DoubleArray, private val trajectory: Boolean = false) {
    val track = ArrayList<Sample>(41)
    var hitTrack: List<Sample> = emptyList()
    var hitFirst = 0.0
    private var first = 0.0
    private var previousTime = Double.NaN
    private var firstInterval = Double.NaN
    private var ends: Pair<Point,Point>? = null
    private var lastHit = Double.NEGATIVE_INFINITY
    private var latched = false
    private var qualified = false
    private var candidate: Sample? = null

    fun reset() { track.clear(); latched = false; qualified = false; candidate = null }
    private fun smallest(from: Int, to: Int, near: Int): Sample {
        var best = min(near,track.size-2)
        for (i in max(0,from)..min(track.size-2,to)) {
            val area = track[i].area ?: continue
            val other = track[best].area
            if (other == null || area < other || (area == other && abs(i-near) < abs(best-near))) best = i
        }
        return track[best]
    }
    private fun traced(point: Sample): Boolean {
        if (point.time < track.first().time) return false
        val seg = track.filter { it.time <= point.time }
        val run = seg.take(max(3,seg.size-areaWindow))
        if (run.size < 3) return false
        val a = run.first(); val b = run.last(); val m = run[run.lastIndex/2]
        val elapsed = b.time-a.time
        val ux = b.p.x-a.p.x; val uy = b.p.y-a.p.y; val length = hypot(ux,uy)
        if (elapsed < traceSpan || length/elapsed*1000 < traceSpeed) return false
        fun pace(p: Sample, q: Sample) = q.p.distance(p.p)/max(1.0,q.time-p.time)
        val v1 = pace(a,m); val v2 = pace(m,b)
        if (max(v1,v2) > tracePace*min(v1,v2)) return false
        for (i in 1 until run.size) {
            val p = run[i].p; val prev = run[i-1].p
            if (((p.x-prev.x)*ux + (p.y-prev.y)*uy)/length < -0.005) return false
            if (abs((p.x-a.p.x)*uy - (p.y-a.p.y)*ux)/length > 0.15*length+0.005) return false
        }
        val early = run.take((run.size+1)/2).mapNotNull { it.area }.maxOrNull() ?: return true
        return !(b.area != null && early > 0 && b.area > early*1.25)
    }
    private fun impact(point: Sample, time: Double): Sample? {
        if (trajectory && !traced(point)) { candidate = null; return null }
        latched = true; candidate = null
        if (time-lastHit < cooldown*1000) return null
        lastHit = time; hitTrack = track.toList(); hitFirst = first
        return point
    }
    private fun outbound(): Sample? {
        val a = track.first(); val b = track[1]
        if (a.time != first) return null
        fun edge(s: Sample): Double {
            val p = project(matrix,s.p)
            return max(abs(p.x-.5),abs(p.y-.5))
        }
        if (edge(a) > .55) return null
        val growing = (a.area ?: 0.0) > 0 && (track.last().area ?: 0.0) >= a.area!!*1.12 &&
            track.indices.drop(1).all { (track[it].area ?: 0.0) >= (track[it-1].area ?: 0.0)*.98 }
        val c = track.getOrNull(2)
        val leaving = c != null && edge(c) > .55 && edge(b) > edge(a) && edge(c) > edge(b) &&
            (a.area ?: 0.0) <= (b.area ?: 0.0) && (b.area ?: 0.0) <= (c.area ?: 0.0)
        if (!growing && !leaving) return null
        val elapsed = b.time-a.time
        val interval = min(if (firstInterval.isNaN() || firstInterval == 0.0) elapsed else firstInterval,elapsed)
        val frac = interval/max(1.0,elapsed)
        return Sample(Point(a.p.x-(b.p.x-a.p.x)*frac,a.p.y-(b.p.y-a.p.y)*frac),a.time-interval,null)
    }
    private fun finish(time: Double): Sample? {
        if (latched || !qualified) return null
        if (track.size == 2) outbound()?.let { return impact(it,time) }
        val index = track.indexOf(candidate)
        return impact(if (index >= 0) smallest(index-areaWindow,index+areaWindow,index)
            else smallest(0,track.lastIndex,track.lastIndex),time)
    }
    fun update(ball: Sample?, time: Double, ballEnds: Pair<Point,Point>? = null): Sample? {
        val interval = time-previousTime
        previousTime = time
        if (track.size == 1 && (firstInterval.isNaN() || firstInterval == 0.0)) firstInterval = interval
        val last = track.lastOrNull()
        var hit: Sample? = null
        if (last != null && (time-last.time > 150 || (ball != null && ball.p.distance(last.p) > .35))) {
            hit = finish(time); reset()
        }
        if (ball == null) return hit
        val prev = track.lastOrNull()
        if (prev != null && prev.p == ball.p && prev.area == ball.area) return hit
        if (track.isEmpty()) {
            ends = ballEnds; first = time
            firstInterval = if (interval > 0 && interval <= 150) interval else Double.NaN
        }
        track.add(ball)
        if (track.size > 40) track.removeAt(0)
        if (track.size == 2) {
            val a = track[0]
            ends?.let { a.p = if (it.first.distance(ball.p) < it.second.distance(ball.p)) it.first else it.second }
            val dx = ball.p.x-a.p.x; val dy = ball.p.y-a.p.y; val dist = hypot(dx,dy)
            qualified = dist >= .004 && dist/max(1.0,time-a.time) >= .0001
            if (time-lastHit < 1000 && dy > abs(dx)) latched = true
        }
        if (latched) return hit
        if (track.size >= 3) outbound()?.let { return hit ?: impact(it,time) }
        if (candidate != null) {
            val i = track.indexOf(candidate)
            return if (i < 0 || track.lastIndex >= i+areaWindow) hit ?: finish(time) else hit
        }
        if (track.size < 3) return hit
        val a = track[track.size-3]; val b = track[track.size-2]
        val dx = b.p.x-a.p.x; val dy = b.p.y-a.p.y
        val nx = ball.p.x-b.p.x; val ny = ball.p.y-b.p.y
        val step = hypot(dx,dy); val next = hypot(nx,ny)
        val speed = step/max(1.0,b.time-a.time)
        if (step >= .004 && speed >= .0001) {
            qualified = true
            val turned = next > 0 && (dx*nx+dy*ny)/(step*next) < .5
            val slowed = next/max(1.0,time-b.time) < speed*.5
            if (turned || slowed) candidate = b
        }
        return hit
    }
}

internal fun estimateSpeed(track: List<Sample>, impact: Double, camera: JSONObject?, distance: Double, first: Double): JSONObject {
    val incoming = track.filter { it.time < impact }
    val result = obj("incomingFrames" to incoming.size,"trackMph" to null,"relativeResidual" to null,
        "flightLowerBoundMph" to null,"mph" to null,"method" to null,"confidence" to "none","reason" to null)
    if (incoming.size < 2) return result.put("reason","need more fps")
    val start = incoming.first()
    val conversion = 3600000.0/63360
    var lower: Double? = null
    if (camera != null && start.xyz != null && start.time == first) {
        val plane = camera.getJSONObject("wallPlane"); val normal = plane.getJSONObject("normal")
        val toWall = plane.getDouble("offset") - listOf("x","y","z").mapIndexed { i,k -> normal.getDouble(k)*start.xyz[i] }.sum()
        val lane = distance*12
        if (toWall in (lane-1e-8)..(1.1*lane)) lower = lane/(impact-start.time)*conversion
    }
    val points = incoming.filter { it.xyz != null }
    var mph: Double? = null; var residual = Double.POSITIVE_INFINITY
    if (points.size >= 3) {
        val mean = points.map { it.time }.average()
        val variance = points.sumOf { (it.time-mean).pow(2) }
        if (variance > 0) {
            var squared = 0.0; var error = 0.0
            for (axis in 0..2) {
                val pos = points.map { it.xyz!![axis] }.average()
                val velocity = points.sumOf { (it.time-mean)*(it.xyz!![axis]-pos) }/variance
                squared += velocity*velocity
                error += points.sumOf { (it.xyz!![axis]-pos-velocity*(it.time-mean)).pow(2) }
            }
            if (squared > 0) { mph = sqrt(squared)*conversion; residual = sqrt(error/(squared*variance)) }
        }
    }
    result.put("trackMph",mph ?: JSONObject.NULL).put("flightLowerBoundMph",lower ?: JSONObject.NULL)
    if (residual.isFinite()) result.put("relativeResidual",residual)
    val flight = residual > .1 && lower != null
    if (!flight && residual > .5) return result.put("reason",if (camera == null) "check calibration" else "unavailable")
    return result.put("mph",if (flight) lower else mph).put("method",if (flight) "time of flight" else "3D track")
        .put("confidence",if (residual <= .1) "good" else "rough")
}

internal class Analyzer(w: Int, h: Int, private val config: JSONObject) {
    private val detector = Detector(w,h,config)
    val tracker = Tracker(config.getJSONObject("settings").getDouble("cooldown"), config.getJSONArray("matrix").doubles(),true)
    private var backgroundChange: Double? = null
    fun frame(pixels: ByteArray, time: Double, change: Double?, candidates: MutableList<Candidate>): JSONObject {
        if (change != null && time < change+400) {
            detector.detect(pixels,null,false,candidates)
            for (candidate in candidates) if (candidate.reason == null) candidate.reason = "projector settling"
            return obj("ball" to null,"hit" to null,"settling" to true)
        }
        val reset = change != backgroundChange
        if (reset) tracker.reset()
        backgroundChange = change
        val last = tracker.track.lastOrNull()?.takeIf { time-it.time <= 150 }
        val ball = detector.detect(pixels,last?.centroid ?: last?.p,reset,candidates)
        if (ball == null && candidates.any { it.reason == "scene change" }) tracker.reset()
        val sample = ball?.let { Sample(it.point,time,it.area,it.xyz,if (it.ends == null) null else it.centroid) }
        val hit = tracker.update(sample,time,ball?.ends)
        return obj("ball" to ball?.json(),"hit" to hit?.p?.json()?.put("time",hit.time)).apply {
            if (hit != null) {
                put("hitTrack",JSONArray(tracker.hitTrack.map { it.json() }))
                put("speed",estimateSpeed(tracker.hitTrack,hit.time,config.optJSONObject("camera"),
                    config.getJSONObject("settings").getDouble("throwDistance"),tracker.hitFirst))
            }
        }
    }
}
