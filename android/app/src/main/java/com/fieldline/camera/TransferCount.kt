package com.fieldline.camera

/** Join capture results and CPU deliveries by sensor timestamp. Either callback can arrive first. */
internal class TransferCount {
    private val captures = LinkedHashMap<Long,Long>()
    private val arrivals = LinkedHashMap<Long,Long>()
    private var received = 0L
    private var lastCapture = -1L
    private var lastArrival = -1L
    var dropped = 0L
        private set
    var matched = false
        private set

    fun capture(timestamp: Long, frameNumber: Long) {
        val seq = arrivals.remove(timestamp)
        if (seq != null) match(frameNumber,seq) else remember(captures,timestamp,frameNumber)
    }
    fun delivered(timestamp: Long) {
        val seq = ++received
        val number = captures.remove(timestamp)
        if (number != null) match(number,seq) else remember(arrivals,timestamp,seq)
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
