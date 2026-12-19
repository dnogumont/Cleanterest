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
import android.os.SystemClock
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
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
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebSettingsCompat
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
    private var splash: View? = null
    private var splashShownAt = 0L
    private var pageColor = Color.WHITE
    private var pinsReady = false
    private var forceDark = false
    @Volatile private var removedFromData = 0
    @Volatile private var hiddenOnPage = 0
    // Hay un menú o la lista de tableros abiertos en la página (Atrás los cierra primero).
    @Volatile private var overlayOpen = false
    private var webDead = false
    private val prefs by lazy { getSharedPreferences("cleanterest", MODE_PRIVATE) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Android 13+: el gesto o botón Atrás llega aquí (también con "atrás predictivo").
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT
            ) { if (!handleBack()) finish() }
        }

        root = FrameLayout(this)
        web = WebView(this)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        applySystemBarInsets(root)
        setContentView(root)
        // Hasta que cargue la página: el color de fondo del modo del sistema.
        applyBarColor(if (isNightMode()) FORCE_DARK_BG else Color.WHITE)

        configureWebView()
        installScript()

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState)
        } else {
            // Se empieza a cargar Pinterest ya, mientras se ve el logo.
            web.loadUrl(intent?.data?.takeIf { isPinterest(it) }?.toString() ?: HOME)
            showSplash()
        }
        if (intent?.action == ACTION_SETTINGS) showSettings()
    }

    /* ---------- Pantalla de carga ---------- */

    // Mismo fondo y mismo tamaño de logo que la pantalla de inicio del sistema
    // (Android 12+), para que el paso de una a otra no se note.
    private fun showSplash() {
        val night = isNightMode()
        val logo = ImageView(this).apply {
            setImageResource(R.drawable.ic_launcher_foreground)
            contentDescription = getString(R.string.app_name)
        }
        val bg = if (night) DARK_BG else SPLASH_BG
        val view = FrameLayout(this).apply {
            setBackgroundColor(bg)
            isClickable = true // que no se pueda tocar la web por debajo
            if (night) {
                // Modo oscuro: fondo oscuro e icono rosa (sin deslumbrar).
                addView(View(this@MainActivity).apply {
                    background = android.graphics.drawable.GradientDrawable().apply {
                        shape = android.graphics.drawable.GradientDrawable.OVAL
                        setColor(SPLASH_BG)
                    }
                }, FrameLayout.LayoutParams(dp(160), dp(160), Gravity.CENTER))
                addView(logo, FrameLayout.LayoutParams(dp(240), dp(240), Gravity.CENTER))
            } else {
                addView(logo, FrameLayout.LayoutParams(dp(288), dp(288), Gravity.CENTER))
            }
        }
        addContentView(view, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        splash = view
        splashShownAt = SystemClock.uptimeMillis()
        setSystemBars(bg)
        // Por si Pinterest tarda o no hay conexión: nunca más de 6 s.
        view.postDelayed({ hideSplash(force = true) }, SPLASH_MAX_MS)
    }

    /** Recarga tapando la página con el logo, para que no se vea el paso de claro a oscuro. */
    private fun reloadBehindSplash() {
        pinsReady = false
        if (splash == null) showSplash()
        web.reload()
    }

    private fun onPinsReady() {
        if (pinsReady) return
        pinsReady = true
        hideSplash()
    }

    /**
     * Quita el logo cuando ya hay pines con imagen (mínimo 1 s). El modo oscuro
     * lo garantiza el script desde el primer instante, así que no hay que esperarlo.
     */
    private fun hideSplash(force: Boolean = false) {
        val view = splash ?: return
        if (!force && !pinsReady) return
        val wait = SPLASH_MIN_MS - (SystemClock.uptimeMillis() - splashShownAt)
        if (wait > 0) { view.postDelayed({ hideSplash(force) }, wait); return }
        splash = null
        setSystemBars(pageColor)
        view.animate().alpha(0f).setDuration(250).withEndAction {
            (view.parent as? ViewGroup)?.removeView(view)
        }.start()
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
    private fun applyBarColor(color: Int) {
        pageColor = color
        root.setBackgroundColor(color)
        // Fondo opaco del mismo color: el WebView no tiene que mezclar capas.
        web.setBackgroundColor(color)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(color))
        if (splash == null) setSystemBars(color)
    }

    @Suppress("DEPRECATION")
    private fun setSystemBars(color: Int) {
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
        // Modo oscuro estable: lo pone el motor del WebView desde el primer pintado.
        forceDark = isNightMode() && WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(web.settings, forceDark)
        }
        // Descargas de Pinterest ("Descargar imagen"): las guarda la app en la galería.
        web.setDownloadListener { url, _, _, _, _ ->
            if (url.startsWith("https://")) downloadOriginal(url)
        }
        CookieManager.getInstance().setAcceptCookie(true)
        web.addJavascriptInterface(Bridge(), "CleanerBridge")
        // La pulsación larga es para Pinterest (menú del pin), no para el menú
        // nativo del navegador (seleccionar texto, guardar imagen...).
        web.setOnLongClickListener { true }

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
                overlayOpen = false
                if (scriptHandler == null) view.evaluateJavascript(script, null)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                // Solo hace falta si el WebView no admite scripts al inicio de página.
                if (scriptHandler == null) view.evaluateJavascript(script, null)
                CookieManager.getInstance().flush()
                // Si la página no tiene pines (p. ej. la de iniciar sesión), quitar el logo igual.
                view.postDelayed({ if (!pinsReady) hideSplash(force = true) }, 3000)
            }

            // Si Android cierra el motor del WebView (falta de memoria), en lugar de
            // quedarse en negro o cerrarse, la app se recarga sola.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (view !== web) return false
                root.removeView(web)
                webDead = true
                web.destroy()
                recreate()
                return true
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
            cacheMode = android.webkit.WebSettings.LOAD_DEFAULT
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            // Sin "; wv" Pinterest sirve la web móvil completa en lugar de la versión reducida.
            userAgentString = userAgentString
                .replace("; wv", "")
                .replace(Regex("Version/\\d+(\\.\\d+)* "), "")
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        // Prioridad alta mientras la app está en pantalla; Android la puede liberar en segundo plano.
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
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
            .put("diag", prefs.getBoolean(KEY_DIAG, false))
            .put("forceDark", forceDark)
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
        val diag = CheckBox(this).apply {
            text = "Modo diagnóstico (para mejorar el filtro)"
            isChecked = prefs.getBoolean(KEY_DIAG, false)
            setPadding(0, dp(4), 0, 0)
        }
        layout.addView(hideAds)
        layout.addView(label)
        layout.addView(words)
        layout.addView(stats)
        layout.addView(diag)
        if (prefs.getBoolean(KEY_DIAG, false)) {
            layout.addView(android.widget.Button(this).apply {
                text = "Copiar diagnóstico de esta pantalla"
                setOnClickListener { copyDiagnostics() }
            })
        }

        AlertDialog.Builder(this)
            .setTitle("Cleanterest")
            .setView(layout)
            .setPositiveButton("Guardar") { _, _ ->
                prefs.edit()
                    .putBoolean(KEY_HIDE_ADS, hideAds.isChecked)
                    .putString(KEY_KEYWORDS, words.text.toString())
                    .putBoolean(KEY_DIAG, diag.isChecked)
                    .apply()
                installScript()
                reloadBehindSplash()
            }
            .setNeutralButton("Recargar") { _, _ -> reloadBehindSplash() }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    /**
     * Copia al portapapeles un informe con los nombres de los campos de
     * publicidad que manda Pinterest y la estructura de lo que hay en pantalla.
     * No incluye contraseñas, cookies ni el contenido de los pines.
     */
    private fun copyDiagnostics() {
        web.evaluateJavascript("window.__cleanterest_diag ? window.__cleanterest_diag() : ''") { value ->
            val text = try {
                org.json.JSONTokener(value).nextValue() as? String ?: ""
            } catch (_: Exception) { "" }
            if (text.isEmpty()) {
                android.widget.Toast.makeText(this, "Activa el modo diagnóstico, guarda y navega un poco", android.widget.Toast.LENGTH_LONG).show()
                return@evaluateJavascript
            }
            val cm = getSystemService(android.content.ClipboardManager::class.java)
            cm.setPrimaryClip(android.content.ClipData.newPlainText("Cleanterest diagnóstico", text))
            android.widget.Toast.makeText(this, "Diagnóstico copiado: pégalo en el chat", android.widget.Toast.LENGTH_LONG).show()
        }
    }

    /* ---------- Descargar a máxima resolución ---------- */

    private var pendingDownload: String? = null

    /**
     * Pinterest guarda cada imagen en varios tamaños (236x, 736x, originals...).
     * Se pide la original y, si no existe, el tamaño más grande disponible.
     */
    private fun downloadOriginal(url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme != "https" || uri.host?.endsWith("pinimg.com") != true) {
            toast("No se ha encontrado la imagen de este pin")
            return
        }
        if (Build.VERSION.SDK_INT < 29 &&
            checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            pendingDownload = url
            requestPermissions(arrayOf(android.Manifest.permission.WRITE_EXTERNAL_STORAGE), REQUEST_STORAGE)
            return
        }
        toast("Descargando a máxima resolución…")
        Thread {
            var saved: String? = null
            for (candidate in imageCandidates(uri) + url) {
                val img = fetchImage(candidate) ?: continue
                saved = saveToGallery(img.first, img.second, Uri.parse(candidate).lastPathSegment ?: "imagen")
                break
            }
            runOnUiThread {
                toast(if (saved != null) "Imagen guardada en la galería (Imágenes/Cleanterest)" else "No se ha podido descargar la imagen")
            }
        }.start()
    }

    private fun imageCandidates(uri: Uri): List<String> {
        val segs = uri.pathSegments
        if (segs.size < 2) return listOf(uri.toString())
        val rest = segs.drop(1).joinToString("/")
        val base = rest.substringBeforeLast('.')
        val ext = rest.substringAfterLast('.', "jpg")
        val exts = listOf(ext, "jpg", "png", "webp", "gif").distinct()
        val host = "https://${uri.host}/"
        return exts.map { "${host}originals/$base.$it" } +
            listOf("1200x", "736x", "564x").map { "$host$it/$rest" }
    }

    /** Descarga una imagen; devuelve (bytes, tipo) o null si no existe o no es una imagen. */
    private fun fetchImage(url: String): Pair<ByteArray, String>? = try {
        val c = java.net.URL(url).openConnection() as java.net.HttpURLConnection
        c.connectTimeout = 8000
        c.readTimeout = 20000
        c.setRequestProperty("User-Agent", web.settings.userAgentString)
        c.setRequestProperty("Referer", "https://www.pinterest.com/")
        val type = c.contentType ?: ""
        val result = if (c.responseCode == 200 && type.startsWith("image/")) {
            c.inputStream.use { it.readBytes() } to type.substringBefore(';')
        } else null
        c.disconnect()
        result
    } catch (_: Exception) { null }

    /** Guarda la imagen en Imágenes/Cleanterest para que aparezca en la galería. */
    private fun saveToGallery(bytes: ByteArray, mime: String, baseName: String): String? = try {
        val ext = when (mime) { "image/png" -> "png"; "image/webp" -> "webp"; "image/gif" -> "gif"; else -> "jpg" }
        val name = "cleanterest_" + baseName.substringBeforeLast('.') + "." + ext
        if (Build.VERSION.SDK_INT >= 29) {
            val values = android.content.ContentValues().apply {
                put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, name)
                put(android.provider.MediaStore.Images.Media.MIME_TYPE, mime)
                put(android.provider.MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Cleanterest")
                put(android.provider.MediaStore.Images.Media.IS_PENDING, 1)
            }
            val resolver = contentResolver
            val item = resolver.insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)!!
            resolver.openOutputStream(item)!!.use { it.write(bytes) }
            values.clear()
            values.put(android.provider.MediaStore.Images.Media.IS_PENDING, 0)
            resolver.update(item, values, null, null)
        } else {
            @Suppress("DEPRECATION")
            val dir = java.io.File(android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_PICTURES), "Cleanterest")
            dir.mkdirs()
            val file = java.io.File(dir, name)
            file.writeBytes(bytes)
            android.media.MediaScannerConnection.scanFile(this, arrayOf(file.absolutePath), arrayOf(mime), null)
        }
        name
    } catch (_: Exception) { null }

    /** Imágenes que la web genera en memoria (blob:/data:) y pasa ya descargadas. */
    private fun saveDataUrl(dataUrl: String) {
        val m = Regex("^data:(image/[a-zA-Z0-9.+-]+);base64,(.*)$", RegexOption.DOT_MATCHES_ALL).find(dataUrl)
        if (m == null) { toast("No se ha podido guardar la imagen"); return }
        if (Build.VERSION.SDK_INT < 29 &&
            checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(android.Manifest.permission.WRITE_EXTERNAL_STORAGE), REQUEST_STORAGE)
            toast("Permite el acceso y vuelve a descargar")
            return
        }
        val (mime, b64) = m.destructured
        Thread {
            val bytes = try { android.util.Base64.decode(b64, android.util.Base64.DEFAULT) } catch (_: Exception) { null }
            val saved = bytes?.let { saveToGallery(it, mime, "imagen_" + System.currentTimeMillis()) }
            runOnUiThread { toast(if (saved != null) "Imagen guardada en la galería (Imágenes/Cleanterest)" else "No se ha podido guardar la imagen") }
        }.start()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_STORAGE) {
            val url = pendingDownload
            pendingDownload = null
            if (url != null && grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED) downloadOriginal(url)
        }
    }

    private fun toast(msg: String) =
        android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_SHORT).show()

    private inner class Bridge {
        @JavascriptInterface
        fun report(fromData: Int, onPage: Int) {
            removedFromData = fromData
            hiddenOnPage = onPage
        }

        @JavascriptInterface
        fun overlay(open: Boolean) {
            overlayOpen = open
        }

        @JavascriptInterface
        fun haptic() {
            runOnUiThread { web.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS) }
        }

        @JavascriptInterface
        fun download(url: String) {
            runOnUiThread { downloadOriginal(url) }
        }

        @JavascriptInterface
        fun saveDataUrl(dataUrl: String) {
            runOnUiThread { this@MainActivity.saveDataUrl(dataUrl) }
        }

        @JavascriptInterface
        fun share(url: String) {
            if (!url.startsWith("https://")) return
            runOnUiThread {
                val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url)
                try { startActivity(Intent.createChooser(send, "Compartir pin")) } catch (_: ActivityNotFoundException) { }
            }
        }

        @JavascriptInterface
        fun ready() {
            runOnUiThread { onPinsReady() }
        }

        @JavascriptInterface
        fun theme(css: String) {
            var color = parseCssColor(css) ?: return
            // El motor oscurece lo claro (blanco -> rgb(18,18,18)); las barras, igual.
            if (forceDark && Color.luminance(color) > 0.5f) color = FORCE_DARK_BG
            runOnUiThread {
                applyBarColor(color)
            }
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
        if (!webDead) web.saveState(outState)
    }

    override fun onPause() {
        if (webDead) { super.onPause(); return }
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
        if (!handleBack()) super.onBackPressed()
    }

    /**
     * Atrás como en la app oficial: vuelve al pin anterior, y así hasta el
     * inicio. Solo sale de la app si ya se está en el inicio.
     */
    private fun handleBack(): Boolean {
        if (overlayOpen) {
            overlayOpen = false
            web.evaluateJavascript("window.__cltCloseOverlay&&window.__cltCloseOverlay()", null)
            return true
        }
        if (web.canGoBack()) { web.goBack(); return true }
        val path = Uri.parse(web.url ?: "").path ?: "/"
        if (path != "/" && path != "" && !path.startsWith("/homefeed")) {
            web.loadUrl(HOME)
            return true
        }
        return false
    }

    override fun onDestroy() {
        closePopup()
        scriptHandler?.remove()
        if (web.parent != null) web.destroy()
        super.onDestroy()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val HOME = "https://www.pinterest.es/"
        private const val REQUEST_FILE = 41
        private const val REQUEST_STORAGE = 42
        const val ACTION_SETTINGS = "com.personal.pinterestcleaner.SETTINGS"
        private val DARK_BG = Color.rgb(17, 17, 17)
        private val SPLASH_BG = Color.rgb(0xE6, 0x00, 0x5C)
        private val FORCE_DARK_BG = Color.rgb(18, 18, 18)
        private const val SPLASH_MIN_MS = 1000L
        private const val SPLASH_MAX_MS = 6000L
        private const val KEY_HIDE_ADS = "hideAds"
        private const val KEY_KEYWORDS = "keywords"
        private const val KEY_DIAG = "diag"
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
