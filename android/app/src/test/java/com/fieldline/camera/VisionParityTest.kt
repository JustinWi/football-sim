package com.fieldline.camera

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.Base64
import java.util.zip.InflaterInputStream

class VisionParityTest {
    private val vectors by lazy {
        JSONObject(requireNotNull(javaClass.getResourceAsStream("/vision.json")).bufferedReader().use { it.readText() })
    }
    private fun compare(path: String, expected: Any, actual: Any?) {
        when (expected) {
            is JSONObject -> {
                assertTrue(path,actual is JSONObject)
                val obj = actual as JSONObject
                assertEquals(path,expected.keys().asSequence().toSet(),obj.keys().asSequence().toSet())
                for (key in expected.keys()) compare("$path.$key",expected.get(key),obj.get(key))
            }
            is JSONArray -> {
                assertTrue(path,actual is JSONArray)
                val array = actual as JSONArray
                assertEquals(path,expected.length(),array.length())
                for (i in 0 until expected.length()) compare("$path[$i]",expected.get(i),array.get(i))
            }
            is Number -> {
                assertTrue(path,actual is Number)
                assertEquals(path,expected.toDouble(),(actual as Number).toDouble(),1e-7)
            }
            else -> assertEquals(path,expected,actual)
        }
    }
    @Test fun fullFrameAnalysisMatchesJavascript() {
        val scenes = vectors.getJSONArray("scenes")
        for (i in 0 until scenes.length()) {
            val scene = scenes.getJSONObject(i)
            val engine = Analyzer(scene.getInt("w"),scene.getInt("h"),scene.getJSONObject("config"))
            val frames = scene.getJSONArray("frames")
            for (j in 0 until frames.length()) {
                val f = frames.getJSONObject(j)
                val pixels = InflaterInputStream(Base64.getDecoder().decode(f.getString("rgba")).inputStream()).use { it.readBytes() }
                val candidates = ArrayList<Candidate>()
                val result = engine.frame(pixels,f.getDouble("time"),if (f.isNull("change")) null else f.getDouble("change"),candidates)
                val settling = result.optBoolean("settling")
                result.remove("settling")
                result.put("track",if (settling) JSONArray() else JSONArray(engine.tracker.track.map { it.json() }))
                result.put("candidates",candidates.candidateJson())
                compare("scene $i frame $j",f.getJSONObject("expected"),result)
            }
        }
    }
    @Test fun trackerMatchesEveryJavascriptStep() {
        val tracks = vectors.getJSONArray("tracks")
        for (i in 0 until tracks.length()) {
            val scenario = tracks.getJSONObject(i)
            val tracker = Tracker(scenario.getDouble("cooldown"),scenario.getJSONArray("matrix").doubles(),scenario.optBoolean("trajectory"))
            val steps = scenario.getJSONArray("steps")
            for (j in 0 until steps.length()) {
                val f = steps.getJSONObject(j); val time = f.getDouble("time")
                val sample = f.optJSONObject("point")?.let {
                    Sample(Point(it.getDouble("x"),it.getDouble("y")),time,if (it.isNull("area")) null else it.getDouble("area"))
                }
                val hit = tracker.update(sample,time)
                val path = scenario.getString("name")+" step "+j
                compare(path,f.get("hit"),hit?.p?.json()?.put("time",hit.time) ?: JSONObject.NULL)
                compare(path,f.getJSONArray("track"),JSONArray(tracker.track.map { it.json() }))
            }
        }
    }
}
