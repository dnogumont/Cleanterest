package com.personal.pinterestcleaner

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream

/**
 * Abre Pinterest web dentro de la app e inyecta cleaner.js, que quita los pines
 * promocionados de los datos del feed antes de que se pinten.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    private var scriptHandler: ScriptHandler? = null
    private var script: String = ""
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var popupDialog: Dialog? = null
    @Volatile private var removedFromData = 0
    @Volatile private var hiddenOnPage = 0
    private val prefs by lazy { getSharedPreferences("cleanterest", MODE_PRIVATE) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        root = FrameLayout(this)
        web = WebView(this).apply { setBackgroundColor(Color.TRANSPARENT) }
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        applySystemBarInsets(root)
        setContentView(root)
        // Hasta que cargue la página: el color de fondo del modo del sistema.
        applyBarColor(if (isNightMode()) DARK_BG else Color.WHITE)

        configureWebView()
        installScript()

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl(intent?.data?.takeIf { isPinterest(it) }?.toString() ?: HOME)
        if (intent?.action == ACTION_SETTINGS) showSettings()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        when {
            intent.action == ACTION_SETTINGS -> showSettings()
            intent.data?.let { isPinterest(it) } == true -> web.loadUrl(intent.data.toString())
        }
    }

    private fun isNightMode(): Boolean =
        (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES

    /** Pinta las barras del sistema del mismo color que la página, como la app oficial. */
    @Suppress("DEPRECATION")
    private fun applyBarColor(color: Int) {
        root.setBackgroundColor(color)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(color))
        if (Build.VERSION.SDK_INT < 35) {
            window.statusBarColor = color
            window.navigationBarColor = color
        }
        val light = Color.luminance(color) > 0.5f
        if (Build.VERSION.SDK_INT >= 30) {
            val flags = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (light) flags else 0, flags)
        } else {
            val flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            val v = window.decorView
            v.systemUiVisibility = if (light) v.systemUiVisibility or flags else v.systemUiVisibility and flags.inv()
        }
    }

    private fun parseCssColor(css: String): Int? {
        val m = Regex("rgba?\\(\\s*(\\d+)[ ,]+(\\d+)[ ,]+(\\d+)(?:[ ,/]+([\\d.]+))?").find(css) ?: return null
        val (r, g, b) = m.destructured
        val a = m.groupValues[4].toFloatOrNull() ?: 1f
        if (a < 0.5f) return null
        return Color.rgb(r.toInt(), g.toInt(), b.toInt())
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        applyCommonSettings(web)
        CookieManager.getInstance().setAcceptCookie(true)
        web.addJavascriptInterface(Bridge(), "CleanerBridge")

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                return when (uri.scheme) {
                    "http", "https" -> {
                        if (isAllowedInApp(uri) || !request.isForMainFrame) false
                        else { openExternal(uri); true }
                    }
                    // intent://, market://, pinterest://: son los "Abrir en la app"; se ignoran.
                    else -> true
                }
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val host = request.url.host ?: return null
                if (BLOCKED_HOSTS.any { host == it || host.endsWith(".$it") }) {
                    return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                }
                return null
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                if (scriptHandler == null) view.evaluateJavascript(script, null)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                // El script ignora la segunda inyección si ya está activo.
                view.evaluateJavascript(script, null)
                CookieManager.getInstance().flush()
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            // Ventanas emergentes (inicio de sesión con Google o Facebook): se abren
            // dentro de la app para que el resultado vuelva a Pinterest.
            override fun onCreateWindow(
                view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message
            ): Boolean {
                val popup = WebView(this@MainActivity)
                applyCommonSettings(popup)
                popup.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                        val u = r.url
                        if (u.scheme != "http" && u.scheme != "https") return true
                        if (isAllowedInApp(u) || !r.isForMainFrame) return false
                        openExternal(u)
                        return true
                    }
                }
                popup.webChromeClient = object : WebChromeClient() {
                    override fun onCloseWindow(window: WebView) = closePopup()
                }
                closePopup()
                popupDialog = Dialog(this@MainActivity, android.R.style.Theme_Material_Light_NoActionBar).apply {
                    setContentView(popup)
                    setOnDismissListener {
                        popup.stopLoading()
                        popup.destroy()
                        if (popupDialog === this) popupDialog = null
                    }
                    show()
                }
                (resultMsg.obj as WebView.WebViewTransport).webView = popup
                resultMsg.sendToTarget()
                return true
            }

            override fun onCloseWindow(window: WebView) = closePopup()

            // Para subir pines propios desde la galería.
            override fun onShowFileChooser(
                view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    startActivityForResult(params.createIntent(), REQUEST_FILE)
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback = null
                    false
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun applyCommonSettings(view: WebView) {
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            mediaPlaybackRequiresUserGesture = true
            // Prepara también la parte del feed que aún no se ve: desplazamiento más fluido.
            offscreenPreRaster = true
            cacheMode = android.webkit.WebSettings.LOAD_DEFAULT
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            // Sin "; wv" Pinterest sirve la web móvil completa en lugar de la versión reducida.
            userAgentString = userAgentString
                .replace("; wv", "")
                .replace(Regex("Version/\\d+(\\.\\d+)* "), "")
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
    }

    private fun closePopup() {
        popupDialog?.dismiss()
        popupDialog = null
        CookieManager.getInstance().flush()
    }

    private fun installScript() {
        val config = JSONObject()
            .put("hideAds", prefs.getBoolean(KEY_HIDE_ADS, true))
            .put("keywords", JSONArray(keywords()))
        script = assets.open("cleaner.js").bufferedReader().use { it.readText() }
            .replace("__CONFIG__", config.toString())
        scriptHandler?.remove()
        scriptHandler = null
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            scriptHandler = WebViewCompat.addDocumentStartJavaScript(web, script, setOf("*"))
        }
    }

    private fun keywords(): List<String> =
        (prefs.getString(KEY_KEYWORDS, "") ?: "")
            .split('\n', ',')
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    private fun showSettings() {
        val pad = dp(20)
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, dp(8), pad, 0)
        }
        val hideAds = CheckBox(this).apply {
            text = "Quitar publicidad"
            isChecked = prefs.getBoolean(KEY_HIDE_ADS, true)
        }
        val label = TextView(this).apply {
            text = "Ocultar también pines que contengan estas palabras (una por línea):"
            setPadding(0, dp(12), 0, dp(4))
        }
        val words = EditText(this).apply {
            setText(keywords().joinToString("\n"))
            hint = "ej.: tatuajes\nnavidad"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            minLines = 3
            gravity = Gravity.TOP or Gravity.START
        }
        val stats = TextView(this).apply {
            text = "En esta sesión: $removedFromData anuncios quitados del feed" +
                if (hiddenOnPage > 0) " y $hiddenOnPage ocultos en la página." else "."
            setPadding(0, dp(12), 0, 0)
            alpha = 0.7f
        }
        layout.addView(hideAds)
        layout.addView(label)
        layout.addView(words)
        layout.addView(stats)

        AlertDialog.Builder(this)
            .setTitle("Cleanterest")
            .setView(layout)
            .setPositiveButton("Guardar") { _, _ ->
                prefs.edit()
                    .putBoolean(KEY_HIDE_ADS, hideAds.isChecked)
                    .putString(KEY_KEYWORDS, words.text.toString())
                    .apply()
                installScript()
                web.reload()
            }
            .setNeutralButton("Recargar") { _, _ -> web.reload() }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private inner class Bridge {
        @JavascriptInterface
        fun report(fromData: Int, onPage: Int) {
            removedFromData = fromData
            hiddenOnPage = onPage
        }

        @JavascriptInterface
        fun theme(css: String) {
            val color = parseCssColor(css) ?: return
            runOnUiThread { applyBarColor(color) }
        }
    }

    private fun isPinterest(uri: Uri): Boolean {
        val host = uri.host?.lowercase() ?: return false
        return PINTEREST_HOST.containsMatchIn(host) || host == "pin.it" ||
            host == "pinimg.com" || host.endsWith(".pinimg.com")
    }

    /** Pinterest y las páginas de inicio de sesión de Google y Facebook se quedan en la app. */
    private fun isAllowedInApp(uri: Uri): Boolean {
        if (isPinterest(uri)) return true
        val host = uri.host?.lowercase() ?: return false
        return LOGIN_HOSTS.any { host == it || host.endsWith(".$it") }
    }

    private fun openExternal(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) { }
    }

    @Suppress("DEPRECATION")
    private fun applySystemBarInsets(root: View) {
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            } else {
                v.setPadding(
                    insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight, insets.systemWindowInsetBottom
                )
            }
            insets
        }
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQUEST_FILE) {
            fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileCallback = null
        } else super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onPause() {
        web.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        closePopup()
        scriptHandler?.remove()
        web.destroy()
        super.onDestroy()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val HOME = "https://www.pinterest.es/"
        private const val REQUEST_FILE = 41
        const val ACTION_SETTINGS = "com.personal.pinterestcleaner.SETTINGS"
        private val DARK_BG = Color.rgb(17, 17, 17)
        private const val KEY_HIDE_ADS = "hideAds"
        private const val KEY_KEYWORDS = "keywords"
        private val PINTEREST_HOST = Regex("(^|\\.)pinterest\\.[a-z]{2,3}(\\.[a-z]{2})?$")
        private val LOGIN_HOSTS = listOf(
            "accounts.google.com",
            "accounts.youtube.com",
            "google.com",
            "gstatic.com",
            "googleapis.com",
            "googleusercontent.com",
            "facebook.com",
            "facebook.net",
            "fbcdn.net",
        )
        private val BLOCKED_HOSTS = listOf(
            "ct.pinterest.com",
            "doubleclick.net",
            "googlesyndication.com",
            "googleadservices.com",
            "google-analytics.com",
            "googletagmanager.com",
        )
    }
}
