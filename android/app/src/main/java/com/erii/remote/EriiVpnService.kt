package com.erii.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import com.easytier.jni.EasyTierJNI
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class EriiVpnService : VpnService() {

    companion object {
        private const val TAG = "EriiVpnService"
        private const val CHANNEL_ID = "erii_vpn_channel"
        private const val NOTIF_ID = 17988
        const val ACTION_START = "com.erii.remote.VPN_START"
        const val ACTION_STOP = "com.erii.remote.VPN_STOP"
        const val INSTANCE_NAME = "erii-android"

        @Volatile var isRunning: Boolean = false
            private set
        @Volatile var localIpv4: String = ""
            private set
        @Volatile var lastError: String = ""
            private set
        @Volatile var latestPeersJson: String = "[]"
            private set
        @Volatile var onStateChanged: (() -> Unit)? = null
    }

    private var vpnInterface: ParcelFileDescriptor? = null
    private var currentCidr: String = ""
    private var currentProxyCidrs: List<String> = emptyList()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private var monitorTask: ScheduledFuture<*>? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START
        if (action == ACTION_STOP) {
            stopVpnInternal()
            stopSelf()
            return START_NOT_STICKY
        }

        val tomlConfig = intent?.getStringExtra("toml_config") ?: ""
        if (tomlConfig.isBlank()) {
            lastError = "缺少局域网配置"
            stopSelf()
            return START_NOT_STICKY
        }

        startForegroundCompat("正在接入异地局域网...")
        scheduler.execute {
            startEasyTierInstance(tomlConfig)
        }
        return START_STICKY
    }

    private fun startForegroundCompat(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL_ID, "Erii 远程局域网 VPN", NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            nm.createNotificationChannel(ch)
        }
        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stopIntent = PendingIntent.getService(
            this, 1,
            Intent(this, EriiVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        val notif = builder
            .setContentTitle("Erii 远程已开启")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_launcher_fg)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(Notification.Action.Builder(null, "断开", stopIntent).build())
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun updateNotification(text: String) {
        try {
            startForegroundCompat(text)
        } catch (_: Throwable) {}
    }

    private fun startEasyTierInstance(tomlConfig: String) {
        try {
            if (!EasyTierJNI.isLoaded) {
                lastError = "当前安装包未包含 EasyTier 原生库"
                isRunning = false
                notifyState()
                stopSelf()
                return
            }
            stopTunOnly()
            try { EasyTierJNI.stopAllInstances() } catch (_: Throwable) {}

            lastError = ""
            val ret = EasyTierJNI.runNetworkInstance(tomlConfig)
            if (ret != 0) {
                lastError = EasyTierJNI.getLastError() ?: "启动 EasyTier 失败 (code=$ret)"
                isRunning = false
                notifyState()
                stopSelf()
                return
            }

            isRunning = true
            notifyState()
            monitorTask?.cancel(false)
            monitorTask = scheduler.scheduleWithFixedDelay({
                pollEasyTierStatus()
            }, 800, 3000, TimeUnit.MILLISECONDS)
        } catch (t: Throwable) {
            Log.e(TAG, "startEasyTierInstance error", t)
            lastError = t.message ?: "启动异常"
            isRunning = false
            notifyState()
            stopSelf()
        }
    }

    private fun intToIp(addr: Long): String {
        return "${(addr shr 24) and 0xFF}.${(addr shr 16) and 0xFF}.${(addr shr 8) and 0xFF}.${addr and 0xFF}"
    }

    private fun parseIpv4Inet(obj: JSONObject?): Pair<String, Int>? {
        if (obj == null) return null
        val addrObj = obj.optJSONObject("address") ?: return null
        if (!addrObj.has("addr")) return null
        val addr = addrObj.optLong("addr", 0L)
        if (addr == 0L) return null
        val prefix = obj.optInt("network_length", 24).coerceIn(8, 32)
        return Pair(intToIp(addr), prefix)
    }

    private fun subnetBase(ip: String, prefix: Int): String {
        val parts = ip.split(".").mapNotNull { it.toIntOrNull() }
        if (parts.size != 4) return ip
        val ipInt = (parts[0] shl 24) or (parts[1] shl 16) or (parts[2] shl 8) or parts[3]
        val mask = if (prefix == 0) 0 else (-1 shl (32 - prefix))
        val net = ipInt and mask
        return "${(net ushr 24) and 0xFF}.${(net ushr 16) and 0xFF}.${(net ushr 8) and 0xFF}.${net and 0xFF}"
    }

    private fun pollEasyTierStatus() {
        try {
            val raw = EasyTierJNI.collectNetworkInfos(10) ?: return
            if (raw.isBlank()) return
            val root = JSONObject(raw)
            val mapObj = root.optJSONObject("map") ?: root
            var info = mapObj.optJSONObject(INSTANCE_NAME)
            if (info == null) {
                val keys = mapObj.keys()
                if (keys.hasNext()) info = mapObj.optJSONObject(keys.next())
            }
            if (info == null) return

            val running = info.optBoolean("running", true)
            if (!running) {
                val err = info.optString("error_msg", "")
                if (err.isNotBlank()) lastError = err
                notifyState()
                return
            }

            val myNode = info.optJSONObject("my_node_info")
            val myInet = parseIpv4Inet(myNode?.optJSONObject("virtual_ipv4"))
            val myIp = myInet?.first ?: ""
            val myPrefix = myInet?.second ?: 24

            // Parse routes -> peers + proxy_cidrs
            val routesArr = info.optJSONArray("routes") ?: JSONArray()
            val peersArr = JSONArray()
            val proxyCidrs = mutableListOf<String>()

            for (i in 0 until routesArr.length()) {
                val r = routesArr.optJSONObject(i) ?: continue
                val rInet = parseIpv4Inet(r.optJSONObject("ipv4_addr"))
                val rIp = rInet?.first ?: ""
                val rHost = r.optString("hostname", "")
                val cidrs = r.optJSONArray("proxy_cidrs")
                if (cidrs != null) {
                    for (j in 0 until cidrs.length()) {
                        val c = cidrs.optString(j, "")
                        if (c.contains("/")) proxyCidrs.add(c)
                    }
                }
                if (rIp.isNotBlank() && rIp != myIp) {
                    val cost = r.optInt("cost", 1)
                    val latMs = r.optDouble("next_hop_lat", -1.0)
                    val pObj = JSONObject().apply {
                        put("ipv4", rIp)
                        put("hostname", if (rHost.isNotBlank()) rHost else rIp)
                        put("cost", if (cost <= 1) "p2p" else "relay($cost)")
                        put("lat_ms", if (latMs >= 0) "%.0f".format(latMs) else "-")
                    }
                    peersArr.put(pObj)
                }
            }

            latestPeersJson = peersArr.toString()

            if (myIp.isNotBlank()) {
                val newCidr = "$myIp/$myPrefix"
                if (newCidr != currentCidr || proxyCidrs != currentProxyCidrs || vpnInterface == null) {
                    currentCidr = newCidr
                    currentProxyCidrs = proxyCidrs.toList()
                    localIpv4 = myIp
                    setupTunInterface(myIp, myPrefix, currentProxyCidrs)
                    updateNotification("已接入局域网 · $myIp")
                }
            }
            notifyState()
        } catch (t: Throwable) {
            Log.w(TAG, "pollEasyTierStatus error: ${t.message}")
        }
    }

    private fun setupTunInterface(ip: String, prefix: Int, proxyCidrs: List<String>) {
        stopTunOnly()
        val builder = Builder()
            .setSession("Erii 远程局域网")
            .setMtu(1380)
            .addAddress(ip, prefix)
            .addRoute(subnetBase(ip, prefix), prefix)

        for (cidr in proxyCidrs) {
            try {
                val parts = cidr.split("/")
                if (parts.size == 2) {
                    builder.addRoute(parts[0], parts[1].toInt())
                }
            } catch (_: Throwable) {}
        }

        val pfd = builder.establish()
        if (pfd == null) {
            lastError = "创建系统 VPN 网卡失败，请重新授权"
            return
        }
        vpnInterface = pfd
        val res = EasyTierJNI.setTunFd(INSTANCE_NAME, pfd.fd)
        if (res != 0) {
            lastError = EasyTierJNI.getLastError() ?: "绑定 TUN 网卡失败"
            Log.e(TAG, "setTunFd failed: $lastError")
        } else {
            lastError = ""
            Log.i(TAG, "EasyTier TUN ready: $ip/$prefix fd=${pfd.fd}")
        }
    }

    private fun stopTunOnly() {
        try { vpnInterface?.close() } catch (_: Throwable) {}
        vpnInterface = null
    }

    private fun stopVpnInternal() {
        monitorTask?.cancel(true)
        monitorTask = null
        isRunning = false
        localIpv4 = ""
        currentCidr = ""
        currentProxyCidrs = emptyList()
        latestPeersJson = "[]"
        stopTunOnly()
        try {
            if (EasyTierJNI.isLoaded) EasyTierJNI.stopAllInstances()
        } catch (_: Throwable) {}
        try { stopForeground(STOP_FOREGROUND_REMOVE) } catch (_: Throwable) {}
        notifyState()
    }

    private fun notifyState() {
        onStateChanged?.invoke()
    }

    override fun onRevoke() {
        super.onRevoke()
        stopVpnInternal()
        stopSelf()
    }

    override fun onDestroy() {
        super.onDestroy()
        stopVpnInternal()
        scheduler.shutdownNow()
    }
}
