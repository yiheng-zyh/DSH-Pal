package com.dsh.mobile.core

import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * 电脑端网关的版本检查与远程升级。
 *
 * ── 为什么要 App 主动问，而不是等网关自己上报 ──
 * 网关的自更新只在**电脑空闲**时动手（无活跃请求、静默 45 秒），而用户往往一开机
 * 就拿手机连上了 —— 那台电脑永远不空闲，更新就一直排在后面。手机上给一个明确的
 * 「网关版本过低」提示，是让用户知道"不是 App 坏了、是电脑端要升级"的唯一途径。
 *
 * ── 为什么"版本未知"也算过低 ──
 * 没有 `control.update` 字段的网关是 0.1.0 之前的版本：它既没有自更新能力，也没有
 * 远程重启控制面。那种情况下"未知"等价于"明确过旧"，必须提示；把未知当成"没问题"
 * 会让用户永远看不到该看到的提示。
 *
 * 但"拿不到"（未配对、断网、403）不等于"版本过低" —— 那只是这一次问不到，不能据此
 * 催用户去电脑上折腾。所以 [Snapshot.known] 与 [Snapshot.version] 分开表达。
 *
 * 鉴权复用 WebView 的配对 Cookie（与 [RemoteRestart] 同一套）：版本信息属于设备信息，
 * 不该给未配对的入口看。
 */
object GatewayUpdate {
    /**
     * 支持自更新与远程升级的最低工具版本。
     *
     * 取值依据：`version.json` 与 `/pal-control/update/…` 是在 0.1.0 引入的；
     * 低于它（或根本没有版本号字段）的网关无法被手机远程升级，只能去电脑上操作。
     */
    const val MIN_VERSION = "0.1.0"

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .dns(DevelopmentDns)
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .callTimeout(12, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    /**
     * 网关版本快照。
     *
     * @param known 是否真的读到了网关自报的版本区（HTTP 200 且响应里有 control）。
     *              为 false 时**不得**据此判定"版本过低"。
     * @param remoteUpgrade 网关是否暴露了 `/pal-control/update`（= 手机能远程升级它）。
     */
    data class Snapshot(
        val known: Boolean = false,
        val version: String? = null,
        val latest: String? = null,
        val updateAvailable: Boolean? = null,
        val autoApply: Boolean? = null,
        val phase: String? = null,
        val lastError: String? = null,
        val remoteUpgrade: Boolean = false,
        val detail: String = "",
    ) {
        /** 低于最低要求（含"已知但无版本号"的旧网关）。 */
        val belowMinimum: Boolean get() = known && GatewayUpdate.belowMinimum(version)

        /** 有新版可装（网关自己已经查到了）。 */
        val newerExists: Boolean get() = updateAvailable == true
    }

    /** 远程升级的结果，[message] 已经是能给用户看的中文。 */
    data class ApplyResult(
        val ok: Boolean,
        val code: String,
        val message: String,
        val needsRestart: Boolean = false,
        val version: String? = null,
    )

    /** 版本号比较：正数表示 a 更新。只比较数字段，忽略前缀与预发布后缀。 */
    fun compare(a: String?, b: String?): Int {
        fun parts(value: String?): List<Int> {
            val text = (value ?: "").trim().removePrefix("v").removePrefix("V")
            val match = Regex("(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?").find(text) ?: return listOf(0, 0, 0)
            return (1..3).map { index -> match.groupValues.getOrNull(index)?.toIntOrNull() ?: 0 }
        }
        val left = parts(a)
        val right = parts(b)
        for (i in 0 until 3) {
            val diff = left[i] - right[i]
            if (diff != 0) return diff
        }
        return 0
    }

    /** 低于 [MIN_VERSION]；版本为空一律算低（旧网关没有版本号字段）。 */
    fun belowMinimum(version: String?): Boolean {
        val text = version?.takeIf { it.isNotBlank() } ?: return true
        return compare(text, MIN_VERSION) < 0
    }

    /** 读一次网关版本。连不上/没权限时返回 [Snapshot.known] = false，不抛异常。 */
    suspend fun read(baseUrl: String, cookie: String): Snapshot = withContext(Dispatchers.IO) {
        val base = baseUrl.trimEnd('/')
        if (base.isBlank()) return@withContext Snapshot(detail = "未配置电脑端地址")
        val request = Request.Builder()
            .url("$base/api/pair/status")
            .get()
            .apply { if (cookie.isNotBlank()) header("Cookie", cookie) }
            .build()
        runCatching {
            client.newCall(request).execute().use { response ->
                val body = response.peekBody(32768).string()
                if (!response.isSuccessful) {
                    // 401/403 = 连得上但没有配对凭据：这是"问不到"，不是"版本过低"。
                    return@use Snapshot(known = false, detail = "HTTP ${response.code}")
                }
                val root = JSONObject(body)
                val control = root.optJSONObject("control")
                    ?: return@use Snapshot(known = false, detail = "电脑端版本信息缺失")
                val update = control.optJSONObject("update")
                if (update == null) {
                    // 0.1.0 之前的网关：有控制面但没有任何更新能力。
                    return@use Snapshot(known = true, version = null, remoteUpgrade = false,
                        detail = "电脑端未提供版本信息")
                }
                Snapshot(
                    known = true,
                    version = update.optString("local").takeIf { it.isNotBlank() && it != "null" },
                    latest = update.optString("latest").takeIf { it.isNotBlank() && it != "null" },
                    updateAvailable = if (update.has("updateAvailable") && !update.isNull("updateAvailable")) {
                        update.optBoolean("updateAvailable")
                    } else null,
                    autoApply = if (update.has("autoApply")) update.optBoolean("autoApply") else null,
                    phase = update.optString("phase").takeIf { it.isNotBlank() },
                    lastError = update.optString("lastError").takeIf { it.isNotBlank() && it != "null" },
                    remoteUpgrade = true,
                )
            }
        }.getOrElse {
            Snapshot(known = false, detail = "连不上电脑端")
        }
    }

    /**
     * 触发电脑端升级。
     *
     * 返回即代表"网关已经受理"：文件替换由网关进程完成，它随后自杀并由重启器拉起。
     * 手机这侧不必等它重启（连接一定会断），所以这里只把受理结果翻译清楚。
     */
    suspend fun apply(baseUrl: String, cookie: String): ApplyResult = withContext(Dispatchers.IO) {
        val base = baseUrl.trimEnd('/')
        if (base.isBlank()) return@withContext ApplyResult(false, "no-base", "未配置电脑端地址")
        val request = Request.Builder()
            .url("$base/pal-control/update/apply")
            .post("{}".toRequestBody(jsonMedia))
            .apply { if (cookie.isNotBlank()) header("Cookie", cookie) }
            .build()
        runCatching {
            client.newCall(request).execute().use { response ->
                val body = response.peekBody(16384).string()
                val json = runCatching { JSONObject(body) }.getOrNull()
                val code = json?.optString("code").orEmpty()
                val error = json?.optString("error").orEmpty()
                val applied = json?.optString("appliedVersion").takeIf { !it.isNullOrBlank() }
                    ?: json?.optString("latest").takeIf { !it.isNullOrBlank() }
                when {
                    response.isSuccessful && (code == "applied" || code == "no-file-change") ->
                        ApplyResult(true, code, if (code == "applied") {
                            "已更新到 ${applied ?: "最新版本"}，网关正在重启"
                        } else {
                            "文件已是最新，无需重启"
                        }, needsRestart = code == "applied", version = applied)
                    code == "already-latest" ->
                        ApplyResult(true, code, "电脑端已是最新版本", needsRestart = false)
                    code == "git-worktree" ->
                        ApplyResult(false, code, "电脑端为源码装法，未执行自动替换；需在电脑上同步源码")
                    code == "busy" ->
                        ApplyResult(false, code, "电脑端已有更新在进行，请稍后重试")
                    response.code == 401 ->
                        ApplyResult(false, "auth-required", "配对凭据失效，请重新打开一次工作台后重试")
                    error.isNotBlank() -> ApplyResult(false, code.ifBlank { "failed" }, "升级失败：$error")
                    else -> ApplyResult(false, "http-${response.code}", "升级失败：HTTP ${response.code}")
                }
            }
        }.getOrElse {
            ApplyResult(false, "network", "连不上电脑端，检查网络或隧道")
        }
    }
}
