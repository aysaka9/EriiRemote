package com.easytier.jni

object EasyTierJNI {
    @Volatile
    var isLoaded: Boolean = false
        private set

    init {
        try {
            System.loadLibrary("easytier_ffi")
        } catch (_: Throwable) {
            // Optional if statically linked
        }
        try {
            System.loadLibrary("easytier_android_jni")
            isLoaded = true
        } catch (_: Throwable) {
            isLoaded = false
        }
    }

    @JvmStatic external fun setTunFd(instanceName: String, fd: Int): Int
    @JvmStatic external fun parseConfig(config: String): Int
    @JvmStatic external fun runNetworkInstance(config: String): Int
    @JvmStatic external fun retainNetworkInstance(instanceNames: Array<String>?): Int
    @JvmStatic external fun collectNetworkInfos(maxLength: Int): String?
    @JvmStatic external fun getLastError(): String?

    @JvmStatic
    fun stopAllInstances(): Int {
        return retainNetworkInstance(null)
    }
}
