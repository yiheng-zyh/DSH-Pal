package com.dsh.mobile.core

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.webkit.WebView

/**
 * 系统 WebView 的版本体检与「去更新」入口。
 *
 * 先把能做到和做不到的说清楚（2026-12-07 与用户确认过）：
 *
 * **能做到**
 *  - 读出当前 WebView 的包名与版本、换算成 Chrome 主版本；
 *  - 判定是否需要更新（DSH 前端要求 Chrome ≥ 80，见 PageErrorText）；
 *  - 一键打开**官方**更新渠道（Play 商店深链，没有商店时退回网页版）；
 *  - 用户装完回来时轮询版本变化，自己刷新页面。
 *
 * **做不到（平台限制，不是偷懒）**
 *  - 拿不到「商店里能升到哪个版本」：只有 Play 客户端知道，没有公开 API；
 *  - 不能自动下载安装包：Google 不提供直链 APK；WebView 是**系统组件**，
 *    第三方镜像的签名通常与系统不匹配，`INSTALL_FAILED_UPDATE_INCOMPATIBLE` 是常态；
 *  - Android 10+ 不允许静默安装，装包必须由用户在系统安装器上确认。
 *  所以这里给的是「打开官方渠道 + 等用户装完 + 自动刷新」，不伪造下载进度。
 */
object WebViewUpdate {
    /** DSH 前端要求的 Chrome 主版本下限（`?.` / `??` 支持从 80 开始）。 */
    const val REQUIRED_MAJOR = 80

    const val PLAY_PACKAGE = "com.android.vending"
    const val CHROME_PACKAGE = "com.android.chrome"

    data class Info(
        val packageName: String,
        val versionName: String,
        val chromeMajor: Int,
        val systemApp: Boolean,
        val playStore: Boolean,
    ) {
        val outdated: Boolean get() = chromeMajor in 1 until REQUIRED_MAJOR
        /** 有商店才谈得上「一键更新」；纯系统内置且没有商店的机型只能随系统更新。 */
        val updatable: Boolean get() = outdated && playStore
        val summary: String
            get() = buildString {
                append("Chrome ").append(if (chromeMajor > 0) chromeMajor else "未知")
                if (versionName.isNotBlank()) append("（").append(versionName).append("）")
                append(" · ").append(packageName)
            }
    }

    /** 结论一句话，界面直接显示。 */
    fun verdict(info: Info?): String = when {
        info == null -> "读不到系统 WebView 信息"
        info.chromeMajor <= 0 -> "读不到 WebView 版本号"
        !info.outdated -> "版本正常，无需更新"
        info.playStore -> "版本过低（需要 Chrome $REQUIRED_MAJOR 或更高），可打开商店更新"
        info.systemApp -> "版本过低，且这台机型没有应用商店：WebView 由系统提供，通常只能随系统更新"
        else -> "版本过低，且未找到可用的官方更新渠道"
    }

    /** 读取当前 WebView。失败返回 null（不抛异常，界面按「读不到」处理）。 */
    fun info(context: Context): Info? {
        val pkg = runCatching { WebView.getCurrentWebViewPackage() }.getOrNull() ?: return null
        val version = pkg.versionName.orEmpty()
        val major = Regex("(\\d+)\\.").find(version)?.groupValues?.get(1)?.toIntOrNull()
            ?: Regex("^(\\d+)$").find(version)?.groupValues?.get(1)?.toIntOrNull()
            ?: 0
        val system = runCatching { ((pkg.applicationInfo?.flags ?: 0) and ApplicationInfo.FLAG_SYSTEM) != 0 }.getOrDefault(false)
        return Info(
            packageName = pkg.packageName.orEmpty(),
            versionName = version,
            chromeMajor = major,
            systemApp = system,
            playStore = installed(context, PLAY_PACKAGE),
        )
    }

    fun installed(context: Context, packageName: String): Boolean =
        runCatching { context.packageManager.getPackageInfo(packageName, 0) }.isSuccess

    /**
     * 打开官方更新渠道。**只返回一定能打开的目标**。
     *
     * 2026-12-07 真机实测（LG V500N / Android 10）：
     *  - `market://details?id=…` 不加 `setPackage` 会弹**选择器**（ResolverActivity），
     *    用户可能点进浏览器；
     *  - `https://play.google.com/…` 在国內基本是白页（而且最终也是交给 Play 商店）；
     *  - `package:…` 的系统「应用信息」页零网络、一定能开。
     * 所以顺序是：商店（显式指定包名，免选择器）→ 应用信息页。不再给网页链接。
     */
    fun updateIntent(context: Context, packageName: String): Intent? {
        if (packageName.isBlank()) return null
        if (installed(context, PLAY_PACKAGE)) {
            val market = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$packageName"))
                .setPackage(PLAY_PACKAGE)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (resolvable(context, market)) return market
        }
        return appInfoIntent(context, packageName)
    }

    /** 系统「应用信息」页：任何设备都能打开，用户可在这里看到版本与系统商店入口。 */
    fun appInfoIntent(context: Context, packageName: String): Intent? {
        if (packageName.isBlank()) return null
        val intent = Intent(
            android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:$packageName"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return if (resolvable(context, intent)) intent else null
    }

    private fun resolvable(context: Context, intent: Intent): Boolean =
        runCatching { context.packageManager.queryIntentActivities(intent, 0).isNotEmpty() }.getOrDefault(false)

    /** 这个入口是商店还是应用信息页（界面据此换文案）。纯函数，便于单测。 */
    /**
     * 这个入口是商店还是应用信息页（界面据此换文案）。
     * 只吃 scheme 而不是 Intent：JVM 单测里 android.jar 的 Intent 是空壳，能吃字符串才测得动。
     */
    fun jumpsToStore(scheme: String?): Boolean =
        scheme == "market"

    /** 版本是否已经比 [before] 更新（用于「用户装完回来」的判断）。 */
    fun upgraded(before: Info?, now: Info?): Boolean {
        if (now == null) return false
        if (!now.outdated) return true
        return before != null && now.chromeMajor > before.chromeMajor
    }
}
