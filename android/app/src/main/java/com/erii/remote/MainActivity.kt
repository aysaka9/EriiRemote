package com.erii.remote

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.easytier.jni.EasyTierJNI
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private val ioExecutor = Executors.newCachedThreadPool()
    private val prefs by lazy { getSharedPreferences("erii_remote_prefs", Context.MODE_PRIVATE) }

    private var pendingUploadIp: String = ""
    private var pendingUploadToken: String = ""
    private var pendingVpnToml: String = ""

    private val vpnPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK && pendingVpnToml.isNotBlank()) {
            launchVpnService(pendingVpnToml)
        } else {
            evalJs("window.__onVpnState && window.__onVpnState(${buildVpnStateJson()})")
        }
    }

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* optional on Android 13+ */ }

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        if (uri == null) {
            evalJs("window.__onUploadDone && window.__onUploadDone({ok:false,canceled:true})")
            return@registerForActivityResult
        }
        val ip = pendingUploadIp
        val token = pendingUploadToken
        ioExecutor.execute {
            uploadUriToPeer(uri, ip, token)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
            addJavascriptInterface(EriiBridge(), "EriiAndroid")
        }
        setContentView(webView)
        webView.loadUrl("file:///android_asset/www/index.html")

        EriiVpnService.onStateChanged = {
            evalJs("window.__onVpnState && window.__onVpnState(${buildVpnStateJson()})")
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.__onBackPress ? window.__onBackPress() : false") { res ->
                    if (res != "true") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })
    }

    override fun onDestroy() {
        super.onDestroy()
        EriiVpnService.onStateChanged = null
        ioExecutor.shutdownNow()
    }

    private fun buildVpnStateJson(): JSONObject {
        val peers = try { JSONArray(EriiVpnService.latestPeersJson) } catch (_: Throwable) { JSONArray() }
        return JSONObject().apply {
            put("jniLoaded", EasyTierJNI.isLoaded)
            put("running", EriiVpnService.isRunning)
            put("localIp", EriiVpnService.localIpv4)
            put("error", EriiVpnService.lastError)
            put("peers", peers)
        }
    }

    private fun launchVpnService(toml: String) {
        val intent = Intent(this, EriiVpnService::class.java).apply {
            action = EriiVpnService.ACTION_START
            putExtra("toml_config", toml)
        }
        ContextCompat.startForegroundService(this, intent)
    }

    private fun buildTomlFromConfig(cfgJson: String): String {
        val obj = JSONObject(cfgJson)
        val netName = obj.optString("network_name", "").trim()
        val netSecret = obj.optString("network_secret", "").trim()
        val hostname = obj.optString("hostname", "").trim().ifBlank {
            ("Android-" + (Build.MODEL ?: "Phone")).replace(Regex("[^a-zA-Z0-9_-]"), "-")
        }
        val staticIp = obj.optString("static_ip", "").trim()
        val peersArr = obj.optJSONArray("public_peers")
        val peers = mutableListOf<String>()
        if (peersArr != null) {
            for (i in 0 until peersArr.length()) {
                val p = peersArr.optString(i, "").trim()
                if (p.isNotBlank()) peers.add(p)
            }
        }
        if (peers.isEmpty()) {
            peers.add("tcp://et.sumnight.top:11010")
            peers.add("tcp://easytier.weiai.org.cn:11010")
            peers.add("tcp://225284.xyz:11010")
        }
        fun escToml(s: String) = s.replace("\\", "\\\\").replace("\"", "\\\"")
        val sb = StringBuilder()
        sb.appendLine("""instance_name = "${EriiVpnService.INSTANCE_NAME}"""")
        sb.appendLine("""hostname = "${escToml(hostname)}"""")
        if (staticIp.isNotBlank()) {
            sb.appendLine("""ipv4 = "${escToml(staticIp)}"""")
            sb.appendLine("dhcp = false")
        } else {
            sb.appendLine("dhcp = true")
        }
        sb.appendLine("listeners = []")
        sb.appendLine()
        sb.appendLine("[network_identity]")
        sb.appendLine("""network_name = "${escToml(netName)}"""")
        sb.appendLine("""network_secret = "${escToml(netSecret)}"""")
        sb.appendLine()
        for (p in peers) {
            sb.appendLine("[[peer]]")
            sb.appendLine("""uri = "${escToml(p)}"""")
            sb.appendLine()
        }
        sb.appendLine("[flags]")
        sb.appendLine("enable_kcp_proxy = true")
        sb.appendLine("no_tun = false")
        return sb.toString()
    }

    private fun evalJs(script: String) {
        runOnUiThread {
            webView.evaluateJavascript(script, null)
        }
    }

    private fun getFileName(uri: Uri): String {
        var name = "upload_${System.currentTimeMillis()}.bin"
        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0 && cursor.moveToFirst()) {
                val n = cursor.getString(idx)
                if (!n.isNullOrBlank()) name = n
            }
        }
        return name
    }

    private fun uploadUriToPeer(uri: Uri, ip: String, token: String) {
        try {
            val fileName = getFileName(uri)
            val encoded = URLEncoder.encode(fileName, "UTF-8")
            val url = URL("http://$ip:17988/api/files/upload?name=$encoded")
            val conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 8000
                readTimeout = 120000
                setChunkedStreamingMode(65536)
                setRequestProperty("X-Erii-Token", token)
                setRequestProperty("Content-Type", "application/octet-stream")
            }
            contentResolver.openInputStream(uri)?.use { input ->
                conn.outputStream.use { out ->
                    val buf = ByteArray(65536)
                    var n: Int
                    while (input.read(buf).also { n = it } != -1) {
                        out.write(buf, 0, n)
                    }
                    out.flush()
                }
            } ?: throw Exception("无法读取所选文件")

            val code = conn.responseCode
            conn.disconnect()
            val payload = JSONObject().apply {
                put("ok", code == 200)
                put("name", fileName)
                if (code != 200) put("error", "HTTP $code")
            }
            evalJs("window.__onUploadDone && window.__onUploadDone(${payload})")
        } catch (e: Exception) {
            val payload = JSONObject().apply {
                put("ok", false)
                put("error", e.message ?: "上传失败")
            }
            evalJs("window.__onUploadDone && window.__onUploadDone(${payload})")
        }
    }

    inner class EriiBridge {
        @JavascriptInterface
        fun loadConfig(): String {
            return prefs.getString("config_json", "{}") ?: "{}"
        }

        @JavascriptInterface
        fun saveConfig(json: String) {
            prefs.edit().putString("config_json", json).apply()
        }

        @JavascriptInterface
        fun getVpnState(): String {
            return buildVpnStateJson().toString()
        }

        @JavascriptInterface
        fun startVpn(cfgJson: String): Boolean {
            return try {
                val toml = buildTomlFromConfig(cfgJson)
                pendingVpnToml = toml
                runOnUiThread {
                    val prep = VpnService.prepare(this@MainActivity)
                    if (prep != null) {
                        vpnPermissionLauncher.launch(prep)
                    } else {
                        launchVpnService(toml)
                    }
                }
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun stopVpn() {
            runOnUiThread {
                val intent = Intent(this@MainActivity, EriiVpnService::class.java).apply {
                    action = EriiVpnService.ACTION_STOP
                }
                startService(intent)
            }
        }

        @JavascriptInterface
        fun sha256(text: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }

        @JavascriptInterface
        fun httpRequest(reqId: String, method: String, urlStr: String, token: String, body: String, timeoutMs: Int) {
            ioExecutor.execute {
                var conn: HttpURLConnection? = null
                try {
                    val url = URL(urlStr)
                    conn = (url.openConnection() as HttpURLConnection).apply {
                        requestMethod = method
                        connectTimeout = if (timeoutMs > 0) minOf(timeoutMs, 8000) else 5000
                        readTimeout = if (timeoutMs > 0) timeoutMs else 6000
                        setRequestProperty("X-Erii-Token", token)
                        if (method == "POST") {
                            doOutput = true
                            setRequestProperty("Content-Type", "application/json; charset=utf-8")
                        }
                    }
                    if (method == "POST" && body.isNotEmpty()) {
                        conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                    }
                    val status = conn.responseCode
                    val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                    val respText = stream?.use { BufferedReader(InputStreamReader(it, Charsets.UTF_8)).readText() } ?: ""
                    val payload = JSONObject().apply {
                        put("id", reqId)
                        put("status", status)
                        put("body", respText)
                    }
                    evalJs("window.__onHttpResponse && window.__onHttpResponse(${payload})")
                } catch (e: Exception) {
                    val payload = JSONObject().apply {
                        put("id", reqId)
                        put("status", 0)
                        put("error", e.message ?: "network error")
                    }
                    evalJs("window.__onHttpResponse && window.__onHttpResponse(${payload})")
                } finally {
                    conn?.disconnect()
                }
            }
        }

        @JavascriptInterface
        fun getClipboard(): String {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = cm.primaryClip
            return if (clip != null && clip.itemCount > 0) {
                clip.getItemAt(0).coerceToText(this@MainActivity)?.toString() ?: ""
            } else ""
        }

        @JavascriptInterface
        fun setClipboard(text: String) {
            runOnUiThread {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("EriiRemote", text))
            }
        }

        @JavascriptInterface
        fun openUrl(url: String): Boolean {
            return try {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun openRdp(ip: String): Boolean {
            return try {
                val encoded = URLEncoder.encode(ip, "UTF-8")
                val uri = Uri.parse("rdp://full%20address=s:$encoded")
                val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun launchPackage(pkgName: String): Boolean {
            return try {
                val intent = packageManager.getLaunchIntentForPackage(pkgName) ?: return false
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun pickAndUploadFile(ip: String, token: String) {
            pendingUploadIp = ip
            pendingUploadToken = token
            runOnUiThread {
                filePickerLauncher.launch(arrayOf("*/*"))
            }
        }

        @JavascriptInterface
        fun downloadFile(ip: String, token: String, fileName: String) {
            ioExecutor.execute {
                var conn: HttpURLConnection? = null
                try {
                    val encoded = URLEncoder.encode(fileName, "UTF-8")
                    val url = URL("http://$ip:17988/api/files/download?name=$encoded")
                    conn = (url.openConnection() as HttpURLConnection).apply {
                        requestMethod = "GET"
                        connectTimeout = 8000
                        readTimeout = 120000
                        setRequestProperty("X-Erii-Token", token)
                    }
                    if (conn.responseCode != 200) {
                        throw Exception("HTTP ${conn.responseCode}")
                    }
                    val input = BufferedInputStream(conn.inputStream)
                    val savedTo: String
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val values = ContentValues().apply {
                            put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/EriiRemote")
                        }
                        val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                            ?: throw Exception("无法创建下载文件")
                        contentResolver.openOutputStream(uri)?.use { out ->
                            input.copyTo(out, 65536)
                        }
                        savedTo = "Download/EriiRemote/$fileName"
                    } else {
                        val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "EriiRemote")
                        dir.mkdirs()
                        val file = File(dir, fileName)
                        FileOutputStream(file).use { out ->
                            input.copyTo(out, 65536)
                        }
                        savedTo = file.absolutePath
                    }
                    val payload = JSONObject().apply {
                        put("ok", true)
                        put("name", fileName)
                        put("path", savedTo)
                    }
                    evalJs("window.__onDownloadDone && window.__onDownloadDone(${payload})")
                } catch (e: Exception) {
                    val payload = JSONObject().apply {
                        put("ok", false)
                        put("error", e.message ?: "下载失败")
                    }
                    evalJs("window.__onDownloadDone && window.__onDownloadDone(${payload})")
                } finally {
                    conn?.disconnect()
                }
            }
        }
    }
}
