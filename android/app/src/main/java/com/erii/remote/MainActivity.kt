package com.erii.remote

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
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
        ioExecutor.shutdownNow()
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
