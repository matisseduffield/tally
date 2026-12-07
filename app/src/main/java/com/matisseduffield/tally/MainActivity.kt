package com.matisseduffield.tally

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.HapticFeedbackConstants
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.content.edit
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.matisseduffield.tally.updates.AppUpdates
import com.matisseduffield.tally.watch.Watch
import org.json.JSONObject
import java.io.File

/**
 * Hosts web/index.html (bundled as assets) in a WebView. The asset loader
 * serves it from a real https origin, so localStorage and the sync server's
 * CORS behave exactly as they do in a browser. A message bridge, limited to
 * that origin, lets the page drive Back, sharing, haptics and update checks,
 * and tells the app which groups to watch for notifications; group links
 * opened on the phone (or from a notification) are handed to the page.
 * When the page asks for a photo, the phone's own photo picker answers.
 */
class MainActivity : ComponentActivity() {
    private companion object {
        const val APP_HOST = WebViewAssetLoader.DEFAULT_DOMAIN
        const val APP_ORIGIN = "https://$APP_HOST"
        const val START_URL = "$APP_ORIGIN/assets/index.html"
        const val BRIDGE_NAME = "tallyApp"
        const val STATE_URL = "url"
        const val STATE_LINK = "link"

        // Changes saved on a weak signal keep retrying this long after the app
        // goes out of sight; then the page's timers stop as usual.
        const val UNSENT_GRACE_MS = 10 * 60 * 1000L

        // The page's tallyBack() closes the top sheet or leaves the open
        // group, and says whether it did anything.
        const val BACK_JS = "(() => typeof tallyBack === 'function' && tallyBack() === true)()"
    }

    private lateinit var web: WebView
    private val updates = AppUpdates(this, ::send)
    private var page: JavaScriptReplyProxy? = null
    private var pendingLink: String? = null
    private var unsent = false
    private var resumed = false
    private var pausedAt = 0L
    private var crashed = false
    private val pauseLater = Runnable { if (!resumed) web.pauseTimers() }
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    // The page choosing a photo: the system photo picker, which needs no
    // permission and hands over only the one picture chosen. The page is owed
    // an answer every time, null when nothing was chosen, or it never asks
    // again. If Android started the app again while the picker was open, the
    // page that asked is gone: the answer then has nowhere to go and is dropped.
    private var photoAsked: ValueCallback<Array<Uri>>? = null
    private val pickPhoto = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        photoAsked?.onReceiveValue(uri?.let { arrayOf(it) })
        photoAsked = null
    }

    // With the bridge, Back is only intercepted while the page has somewhere
    // to go back to (a sheet or a group; its "back" message), so the system's
    // predictive back gesture works on the home screen.
    private val pageBack = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            web.evaluateJavascript(BACK_JS, null)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !night
            isAppearanceLightNavigationBars = !night
        }

        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web = WebView(this).apply {
            setBackgroundColor(getColor(R.color.page_bg))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            // Follow the phone's font size setting.
            settings.textZoom = (resources.configuration.fontScale * 100).toInt()
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    view: WebView,
                    callback: ValueCallback<Array<Uri>>,
                    params: FileChooserParams,
                ): Boolean {
                    // One at a time: an earlier one still waiting chose nothing.
                    photoAsked?.onReceiveValue(null)
                    photoAsked = callback
                    runCatching {
                        pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    }.onFailure {
                        photoAsked = null
                        callback.onReceiveValue(null)
                    }
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? = assets.shouldInterceptRequest(request.url)

                // If Android ends the page's renderer (low memory), start the
                // screen again rather than letting the whole app crash.
                // A page that crashed starts again from the home screen, so a
                // group that crashes it can't do so over and over.
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    crashed = detail.didCrash()
                    recreate()
                    return true
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (request.url.host == APP_HOST) return false
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                    return true
                }
            }
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.page_bg))
            addView(web)
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, BRIDGE_NAME, setOf(APP_ORIGIN)) { _, message, origin, isMainFrame, reply ->
                if (isMainFrame && origin == APP_ORIGIN.toUri()) onPageMessage(message, reply)
            }
            onBackPressedDispatcher.addCallback(this, pageBack)
        } else {
            // Older WebView without the bridge: always ask the page first.
            onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    web.evaluateJavascript(BACK_JS) { handled ->
                        if (handled != "true") moveTaskToBack(true)
                    }
                }
            })
        }
        // Started again (a theme or font size change, or Android ending the app
        // while it was away): reopen where the page was, such as a group's #g=id.
        // The link that first opened the app was taken then, so it isn't again,
        // unless the page hadn't been handed it yet.
        val restored = savedInstanceState?.getString(STATE_URL)?.takeIf(::isOwnPage)
        web.loadUrl(restored ?: START_URL)
        if (savedInstanceState == null) takeLink(intent)
        else pendingLink = savedInstanceState.getString(STATE_LINK)

        updates.start(firstCreate = savedInstanceState == null)
    }

    // Out of sight, the page's timers and syncing stop entirely; they resume
    // (and catch up) as soon as the app is back. Changes not yet sent are the
    // exception: the page keeps retrying them for a while (it says when it has
    // some), and its timers stop once they're sent or the while is up.
    override fun onResume() {
        super.onResume()
        resumed = true
        web.removeCallbacks(pauseLater)
        Watch.foreground = true
        web.onResume()
        web.resumeTimers()
        updates.onResume()
    }

    override fun onPause() {
        resumed = false
        pausedAt = System.currentTimeMillis()
        Watch.foreground = false
        web.onPause()
        if (unsent) web.postDelayed(pauseLater, UNSENT_GRACE_MS) else web.pauseTimers()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (!crashed) web.url?.takeIf(::isOwnPage)?.let { outState.putString(STATE_URL, it) }
        pendingLink?.let { outState.putString(STATE_LINK, it) }
    }

    override fun onDestroy() {
        web.removeCallbacks(pauseLater)
        photoAsked?.onReceiveValue(null)
        photoAsked = null
        web.destroy()
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takeLink(intent)
    }

    /**
     * A group link opened on the phone, or a group's notification tapped:
     * hand it to the page (now, or once it says hello).
     */
    private fun takeLink(intent: Intent?) {
        val group = intent?.getStringExtra(Watch.EXTRA_GROUP)
        if (group != null) {
            pendingLink = "${Watch.SITE}/g/$group"
            intent.removeExtra(Watch.EXTRA_GROUP)
        } else {
            if (intent?.action != Intent.ACTION_VIEW) return
            pendingLink = intent.dataString ?: return
            intent.data = null
        }
        sendLink()
    }

    private fun sendLink() {
        val url = pendingLink ?: return
        if (page == null) return
        send(JSONObject().put("type", "openLink").put("url", url))
        pendingLink = null
    }

    private fun onPageMessage(message: WebMessageCompat, reply: JavaScriptReplyProxy) {
        val msg = runCatching { JSONObject(message.data ?: return) }.getOrNull() ?: return
        when (msg.optString("type")) {
            "hello" -> {
                page = reply
                send(JSONObject().put("type", "info").put("version", BuildConfig.VERSION_NAME).put("updates", BuildConfig.SELF_UPDATER))
                updates.onPageReady()
                sendLink()
            }
            "back" -> pageBack.isEnabled = msg.optBoolean("enabled")
            "unsent" -> {
                unsent = msg.optBoolean("on")
                if (resumed) return
                web.removeCallbacks(pauseLater)
                // Sent while out of sight: nothing left to retry, so stop now. A
                // change that arrives just after the app left gets what's left of
                // the same while, never a new one.
                val left = pausedAt + UNSENT_GRACE_MS - System.currentTimeMillis()
                if (unsent && left > 0) {
                    web.resumeTimers()
                    web.postDelayed(pauseLater, left)
                } else web.pauseTimers()
            }
            "share" -> if (msg.has("file")) shareFile(msg) else runCatching {
                val send = Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_SUBJECT, msg.optString("title"))
                    .putExtra(Intent.EXTRA_TEXT, msg.optString("text"))
                startActivity(Intent.createChooser(send, null))
            }
            // System tap feedback; Android skips it if touch feedback is off.
            "haptic" -> web.performHapticFeedback(
                if (msg.optString("kind") == "tick") HapticFeedbackConstants.CLOCK_TICK
                else HapticFeedbackConstants.VIRTUAL_KEY,
            )
            "watch" -> {
                val groups = msg.optJSONArray("groups") ?: return
                Watch.update(this, groups)
                askForNotificationsOnce(groups.length() > 0)
            }
            "checkUpdate" -> updates.checkNow()
            "installUpdate" -> updates.installPending()
        }
    }

    /**
     * An exported spreadsheet: written to the app's cache as a .csv (the only
     * folder FileProvider hands out) and shared as a file, not as pasted text.
     */
    private fun shareFile(msg: JSONObject) = runCatching {
        val base = msg.optString("file").removeSuffix(".csv").replace(Regex("[^A-Za-z0-9 _-]"), "").trim().take(60)
        val folder = File(cacheDir, "exports").apply { mkdirs() }
        folder.listFiles()?.forEach { it.delete() }
        val file = File(folder, "${base.ifEmpty { "Tally" }}.csv")
        // A byte-order mark, so Excel reads accents and currency signs right.
        file.writeText("\uFEFF" + msg.optString("text"))
        val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
        val send = Intent(Intent.ACTION_SEND)
            .setType("text/csv")
            .putExtra(Intent.EXTRA_STREAM, uri)
            .putExtra(Intent.EXTRA_SUBJECT, msg.optString("title"))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = android.content.ClipData.newRawUri(file.name, uri)
        startActivity(Intent.createChooser(send, null))
    }

    /** Android 13+ asks before notifying: once, when there's a group to hear about. */
    private fun askForNotificationsOnce(haveGroups: Boolean) {
        if (!haveGroups || Build.VERSION.SDK_INT < 33 || Watch.notificationsOn(this)) return
        val prefs = getSharedPreferences("app", MODE_PRIVATE)
        if (prefs.getBoolean("askedNotifications", false)) return
        prefs.edit { putBoolean("askedNotifications", true) }
        askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    /** Only the bundled page itself, never another site, is reopened after a restart. */
    private fun isOwnPage(url: String): Boolean {
        val uri = url.toUri()
        return uri.scheme == "https" && uri.host == APP_HOST && uri.path == "/assets/index.html"
    }

    // Only reachable when WEB_MESSAGE_LISTENER is supported: [page] is set by a bridge message.
    @SuppressLint("RequiresFeature")
    private fun send(json: JSONObject) {
        runCatching { page?.postMessage(json.toString()) }
    }

}
