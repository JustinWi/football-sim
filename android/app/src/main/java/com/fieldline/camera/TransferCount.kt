package com.fieldline.camera

/** Join capture results and CPU deliveries by sensor timestamp. Either callback can arrive first. */
internal class TransferCount(private val codecTimestamps: Boolean = false) {
    private val captures = LinkedHashMap<Long,Long>()
    private val arrivals = LinkedHashMap<Long,Long>()
    private var received = 0L
    private var lastCapture = -1L
    private var lastArrival = -1L
    var dropped = 0L
        private set
    var matched = false
        private set
    private var startNs = 0L
    private var startNumber = -1L
    var sensorFps: Double? = null
        private set

    fun capture(timestamp: Long, frameNumber: Long) {
        if (startNumber < 0 || (timestamp-startNs >= 500_000_000 && frameNumber > startNumber)) {
            if (startNumber >= 0) sensorFps = (frameNumber-startNumber)*1e9/(timestamp-startNs)
            startNs = timestamp
            startNumber = frameNumber
        }
        val key = if (codecTimestamps) timestamp/1000 else timestamp
        val seq = arrivals.remove(key)
        if (seq != null) match(frameNumber,seq) else remember(captures,key,frameNumber)
    }
    fun delivered(timestamp: Long) {
        val seq = ++received
        val key = if (codecTimestamps) timestamp/1000 else timestamp
        val number = captures.remove(key)
        if (number != null) match(number,seq) else remember(arrivals,key,seq)
    }
    private fun remember(map: LinkedHashMap<Long,Long>, stamp: Long, number: Long) {
        map[stamp] = number
        if (map.size > 128) map.remove(map.keys.first())
    }
    private fun match(number: Long, seq: Long) {
        if (number <= lastCapture || seq <= lastArrival) return
        if (lastArrival >= 0) {
            dropped += ((number-lastCapture)-(seq-lastArrival)).coerceAtLeast(0)
            matched = true
        }
        lastCapture = number; lastArrival = seq
    }
}

/** Throughput in completion time, including the active detector and review store. */
internal class DeliveryRate {
    private var start = -1L
    private var last = -1L
    private var intervals = 0
    val elapsedNs get() = last-start
    val fps get() = if (elapsedNs > 0) intervals*1e9/elapsedNs else 0.0

    fun completed(now: Long) {
        last = now
        if (start < 0) start = now else intervals++
    }
    fun reset() {
        start = last
        intervals = 0
    }
}
