package com.fieldline.camera

import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

internal class PictureServer(address: InetAddress) : Closeable {
    private val token = ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    private val socket = ServerSocket(0, 8, address)
    private val base = "http://${address.hostAddress}:${socket.localPort}/$token/"
    private val request = Regex("GET /$token/([1-9][0-9]*)\\.png HTTP/1\\.[01]")
    private val pictures = linkedMapOf<Long, ByteArray>()
    private var number = 0L
    private val pool = ThreadPoolExecutor(2, 2, 0L, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(8))
    private val clients = mutableSetOf<Socket>()

    init {
        thread(isDaemon = true, name = "Cast pictures") {
            while (!socket.isClosed) {
                val client = runCatching { socket.accept() }.getOrNull() ?: break
                synchronized(clients) {
                    if (socket.isClosed) client.close() else {
                        clients.add(client)
                        try {
                            pool.execute {
                                try { client.use { runCatching { serve(it) } } }
                                finally { synchronized(clients) { clients.remove(client) } }
                            }
                        } catch (_: RejectedExecutionException) { clients.remove(client); client.close() }
                    }
                }
            }
        }
    }

    @Synchronized fun put(png: ByteArray): String {
        pictures[++number] = png
        if (pictures.size > 3) pictures.remove(pictures.keys.first())
        return "$base$number.png"
    }

    private fun serve(client: Socket) {
        client.soTimeout = 5000
        val input = client.getInputStream().buffered()
        val header = StringBuilder()
        while (header.length < 8192 && !header.endsWith("\r\n\r\n")) {
            val ch = input.read()
            if (ch < 0) break
            header.append(ch.toChar())
        }
        val id = if (header.endsWith("\r\n\r\n"))
            request.matchEntire(header.toString().substringBefore("\r\n"))?.groupValues?.get(1)?.toLongOrNull() else null
        val png = synchronized(this) { id?.let { pictures[it] } }
        val status = if (png == null) "404 Not Found" else "200 OK"
        val type = if (png == null) "" else "Content-Type: image/png\r\n"
        client.getOutputStream().apply {
            write(("HTTP/1.1 $status\r\n${type}Content-Length: ${png?.size ?: 0}\r\n" +
                "Cache-Control: no-store\r\nConnection: close\r\n\r\n").toByteArray(Charsets.US_ASCII))
            if (png != null) write(png)
        }
    }

    override fun close() {
        socket.close()
        synchronized(clients) { clients.forEach { runCatching { it.close() } }; clients.clear() }
        pool.shutdownNow()
        synchronized(this) { pictures.clear() }
    }
}
