package com.fieldline.camera

import android.app.Activity
import android.content.Context
import androidx.mediarouter.media.MediaRouteSelector
import androidx.mediarouter.media.MediaRouter
import com.google.android.gms.cast.Cast
import com.google.android.gms.cast.CastMediaControlIntent
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.cast.framework.CastOptions
import com.google.android.gms.cast.framework.CastSession
import com.google.android.gms.cast.framework.OptionsProvider
import com.google.android.gms.cast.framework.SessionManagerListener
import com.google.android.gms.cast.framework.SessionProvider
import com.google.android.gms.cast.framework.media.CastMediaOptions
import org.json.JSONArray
import org.json.JSONObject

const val CAST_NAMESPACE = "urn:x-cast:com.fieldline.target"

class CastOptionsProvider : OptionsProvider {
    override fun getCastOptions(context: Context): CastOptions = CastOptions.Builder()
        .setReceiverApplicationId(BuildConfig.CAST_APP_ID)
        .setSupportedNamespaces(listOf(CAST_NAMESPACE))
        .setStopReceiverApplicationWhenEndingSession(true)
        .setResumeSavedSession(false)
        .setEnableReconnectionService(false)
        .setCastMediaOptions(CastMediaOptions.Builder().setNotificationOptions(null).setMediaSessionEnabled(false).build())
        .build()
    override fun getAdditionalSessionProviders(context: Context): List<SessionProvider>? = null
}

internal class CastLink(private val activity: Activity, private val emit: (String, Any) -> Unit) {
    @Volatile private var castContext: CastContext? = null
    private var session: CastSession? = null
    private var router: MediaRouter? = null
    private var discovering = false
    private val anyCastSelector = MediaRouteSelector.Builder()
        .addControlCategory(CastMediaControlIntent.categoryForCast(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID))
        .build()
    val available get() = castContext != null

    private val messages = Cast.MessageReceivedCallback { _, namespace, message ->
        if (namespace == CAST_NAMESPACE) runCatching { emit("castMessage", JSONObject(message)) }
    }
    private val sessions = object : SessionManagerListener<CastSession> {
        override fun onSessionStarting(s: CastSession) = state("connecting", s)
        override fun onSessionStarted(s: CastSession, id: String) = attach(s)
        override fun onSessionStartFailed(s: CastSession, error: Int) = detach("failed")
        override fun onSessionEnding(s: CastSession) {}
        override fun onSessionEnded(s: CastSession, error: Int) = detach("off")
        override fun onSessionResuming(s: CastSession, id: String) {}
        override fun onSessionResumed(s: CastSession, wasSuspended: Boolean) = attach(s)
        override fun onSessionResumeFailed(s: CastSession, error: Int) = detach("off")
        override fun onSessionSuspended(s: CastSession, reason: Int) = state("connecting", s)
    }
    private val routes = object : MediaRouter.Callback() {
        override fun onRouteAdded(router: MediaRouter, route: MediaRouter.RouteInfo) = devices()
        override fun onRouteRemoved(router: MediaRouter, route: MediaRouter.RouteInfo) = devices()
        override fun onRouteChanged(router: MediaRouter, route: MediaRouter.RouteInfo) = devices()
    }

    fun start() {
        if (BuildConfig.CAST_APP_ID.isEmpty()) return
        runCatching {
            CastContext.getSharedInstance(activity, activity.mainExecutor).addOnSuccessListener { cast ->
                if (activity.isDestroyed) return@addOnSuccessListener
                castContext = cast
                cast.sessionManager.addSessionManagerListener(sessions, CastSession::class.java)
                cast.sessionManager.currentCastSession?.let { if (it.isConnected) attach(it) }
                emit("castReady", true)
            }
        }
    }
    fun discover(on: Boolean) {
        val selector = castContext?.mergedSelector ?: return
        val r = router ?: MediaRouter.getInstance(activity).also { router = it }
        if (on != discovering) {
            discovering = on
            if (on) {
                val combined = MediaRouteSelector.Builder().addSelector(selector).addSelector(anyCastSelector).build()
                r.addCallback(combined, routes, MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY or MediaRouter.CALLBACK_FLAG_PERFORM_ACTIVE_SCAN)
            } else r.removeCallback(routes)
        }
        if (on) devices()
    }
    fun restartDiscovery() {
        if (!discovering) return
        discover(false)
        discover(true)
    }
    private fun devices() {
        val r = router ?: return
        val selector = castContext?.mergedSelector ?: return
        val list = JSONArray()
        for (route in r.routes) {
            if (route.isDefault || route.isBluetooth || !route.isEnabled) continue
            val ready = route.matchesSelector(selector)
            if (ready || route.matchesSelector(anyCastSelector))
                list.put(obj("id" to route.id, "name" to route.name, "selected" to (ready && route.isSelected), "ready" to ready))
        }
        emit("castDevices", list)
    }
    fun select(id: String) { router?.routes?.firstOrNull { it.id == id }?.select() }
    fun stop() { castContext?.sessionManager?.endCurrentSession(true) }
    fun send(message: String) {
        session?.takeIf { it.isConnected }?.let { runCatching { it.sendMessage(CAST_NAMESPACE, message) } }
    }
    private fun attach(s: CastSession) {
        session = s
        runCatching { s.setMessageReceivedCallbacks(CAST_NAMESPACE, messages) }
        state("connected", s)
    }
    private fun detach(next: String) {
        session?.let { runCatching { it.removeMessageReceivedCallbacks(CAST_NAMESPACE) } }
        session = null
        emit("cast", obj("state" to next, "name" to null))
        if (discovering) devices()
    }
    private fun state(name: String, s: CastSession) = emit("cast", obj("state" to name, "name" to s.castDevice?.friendlyName))
    fun close() {
        discover(false)
        castContext?.sessionManager?.let {
            it.removeSessionManagerListener(sessions, CastSession::class.java)
            it.endCurrentSession(true)
        }
        session = null
        castContext = null
    }
}
