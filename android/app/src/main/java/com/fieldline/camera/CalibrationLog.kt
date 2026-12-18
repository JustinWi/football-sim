package com.fieldline.camera

import android.content.ContentValues
import android.content.Context
import android.os.Environment
import android.provider.MediaStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.OutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

internal class CalibrationLog(context: Context, private val rewind: () -> RewindStore?,
                              private val report: (String) -> Unit) : Closeable {
    private val resolver = context.contentResolver
    private val executor = Executors.newSingleThreadScheduledExecutor()
    private val delayed = mutableMapOf<Int, Pair<ScheduledFuture<*>, Runnable>>()
    private var folder = ""
    private var started = 0L
    private var counter = 0
    private var reported = false

    @Synchronized fun start() {
        started = maxOf(System.currentTimeMillis(),started+1000)
        folder = "calib-"+SimpleDateFormat("yyyyMMdd-HHmmss",Locale.US).format(Date(started))
        counter = 0
        reported = false
    }

    private fun saving(block: () -> Unit) {
        try { block() }
        catch (_: Exception) {
            if (!reported) { reported = true; report("Could not save calibration data.") }
        }
    }

    private fun write(folder: String, name: String, mime: String, body: (OutputStream) -> Unit) {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME,name)
            put(MediaStore.MediaColumns.MIME_TYPE,mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH,Environment.DIRECTORY_DOWNLOADS+"/Fieldline/"+folder)
            put(MediaStore.MediaColumns.IS_PENDING,1)
        }
        val uri = requireNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI,values))
        try {
            requireNotNull(resolver.openOutputStream(uri)).use(body)
            values.clear(); values.put(MediaStore.MediaColumns.IS_PENDING,0)
            check(resolver.update(uri,values,null,null) == 1)
        } catch (e: Exception) {
            resolver.delete(uri,null,null)
            throw e
        }
    }

    @Synchronized fun event(json: String, clipFrom: Double, clipTo: Double, source: String): Int {
        val n = counter++
        val path = folder
        val suffix = "%04d".format(Locale.US,n)
        val clip = if (source in listOf("live","rewind") && clipTo > clipFrom) "clip-$suffix.zip" else null
        executor.execute { saving {
            val event = JSONObject(json).put("n",n).put("clip",clip ?: JSONObject.NULL)
            val kind = event.getString("kind").replace(Regex("[^a-z-]"),"")
            write(path,"event-$suffix-$kind.json","application/json") { it.write(event.toString().toByteArray()) }
        } }
        if (clip != null) {
            val store = rewind()
            // Snapshot a scrubbed window before the bridge returns and JS releases its hold.
            val held = if (source == "rewind") runCatching { requireNotNull(store).clip(clipFrom,clipTo) } else null
            val job = Runnable { saving {
                val frames = held?.getOrThrow() ?: requireNotNull(store).clip(clipFrom,clipTo)
                check(frames.isNotEmpty())
                write(path,clip,"application/zip") { out ->
                    ZipOutputStream(out).use { zip ->
                        val manifest = JSONArray()
                        frames.forEachIndexed { i,(frame,raw) ->
                            val name = "frame-%03d.jpg".format(Locale.US,i)
                            zip.putNextEntry(ZipEntry(name))
                            zip.write(rgb565Jpeg(raw.width,raw.height,raw.rgb565)); zip.closeEntry()
                            manifest.put(obj("name" to name,"id" to frame.id,"time" to frame.time,
                                "width" to frame.width,"height" to frame.height))
                        }
                        zip.putNextEntry(ZipEntry("frames.json")); zip.write(manifest.toString().toByteArray()); zip.closeEntry()
                    }
                }
            } }
            if (source == "live") synchronized(delayed) {
                val timer = executor.schedule(Runnable {
                    val claimed = synchronized(delayed) { delayed.remove(n) != null }
                    if (claimed) job.run()
                },1300,TimeUnit.MILLISECONDS)
                delayed[n] = timer to job
            } else executor.execute(job)
        }
        return n
    }

    // Capture has stopped. Save the available tail before its rewind files are released.
    @Synchronized fun finish() {
        synchronized(delayed) {
            delayed.values.forEach { (timer,job) -> timer.cancel(false); executor.execute(job) }
            delayed.clear()
        }
        executor.submit {}.get()
    }

    override fun close() { finish(); executor.shutdown() }
}
