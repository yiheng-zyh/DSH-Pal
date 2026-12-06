package com.dsh.mobile.core

import org.json.JSONObject

/**
 * 远程重启的协议层：只做解析与文案，不碰网络、不碰 Android 框架。
 *
 * 为什么要单独劈出来：App 里能跑单测的只有 `core/` 下的纯逻辑（`PageReload`、
 * `ShellScreen`、`DshWebView` 全都没有测试，改了也没法自动验）。重启是个
 * 「失败代价很高」的路径 —— 用户正在外面，唯一入口断了 —— 所以把「怎么读网关的
 * 一句话」「哪个状态该说什么话」都放在这里，用单测钉死。
 */
enum class RestartPhase {
    ACCEPTED, STOPPING, STOPPED, LAUNCHING, LISTENING, READY, DONE, FAILED;

    val terminal: Boolean get() = this == DONE || this == FAILED

    /** 进度条用它：真实耗时不可预测，所以只给「相对位置」，不假装是百分比时间。 */
    val progress: Int
        get() = when (this) {
            ACCEPTED -> 5
            STOPPING -> 20
            STOPPED -> 35
            LAUNCHING -> 50
            LISTENING -> 75
            READY -> 90
            DONE -> 100
            FAILED -> 0
        }

    companion object {
        fun parse(raw: String?): RestartPhase? {
            val text = raw?.trim().orEmpty()
            if (text.isEmpty()) return null
            return values().firstOrNull { it.name.equals(text, ignoreCase = true) }
        }
    }
}

data class RestartEvent(val phase: RestartPhase, val message: String, val seq: Int)

/** 网关 `/pal-control/status` 里「正在进行/刚结束」的那次重启的快照。 */
data class RestartSnapshot(val runId: String, val phase: RestartPhase, val startedAt: Long)

/**
 * 一次重启请求的受理结果。
 *
 * 四种「没成功」必须分得开，否则界面会把用户往错的方向引：
 * [authRequired] 是页面没登录（去登录），[busy] 是已经在重启（等着），
 * [retryAfterMs] 是刚重启过被限流（等几分钟），[unsupported] 是电脑端太旧（去升级）。
 */
data class RestartStart(
    val runId: String? = null,
    val message: String = "",
    val authRequired: Boolean = false,
    val busy: Boolean = false,
    val unsupported: Boolean = false,
    val retryAfterMs: Long = 0,
) {
    val ok: Boolean get() = !runId.isNullOrBlank()
}

object RestartProtocol {
    const val PATH = "/pal-control"
    private const val DEFAULT_RATE_LIMIT_MS = 90_000L

    /**
     * 解析一条 SSE 的 `data:` 负载。
     *
     * 解析不出来就返回 null 而不是抛异常：这条流是「尽力而为的进度播报」，
     * 某一帧坏了不该让整个重启界面崩掉 —— 用户真正关心的重启本身还在电脑上跑。
     */
    fun parseEvent(data: String): RestartEvent? {
        val json = runCatching { JSONObject(data) }.getOrNull() ?: return null
        val phase = RestartPhase.parse(json.optString("phase")) ?: return null
        return RestartEvent(
            phase = phase,
            message = json.optString("message").trim(),
            seq = json.optInt("seq", 0),
        )
    }

    /**
     * 解析 `/pal-control/status` 的响应。没有 run（idle）或解析不了都返回 null。
     *
     * 「发起请求超时」不等于「网关没收到」——移动网络上 POST 迟到 8 秒是实测过的，
     * App 12 秒超时时网关那边其实已经在重启了。用这个接口把进度接回来。
     */
    fun parseStatus(body: String): RestartSnapshot? {
        val json = runCatching { JSONObject(body) }.getOrNull() ?: return null
        val run = json.optJSONObject("run") ?: return null
        val runId = run.optString("id").takeIf { it.isNotBlank() } ?: return null
        val phase = RestartPhase.parse(run.optString("phase")) ?: return null
        return RestartSnapshot(runId, phase, run.optLong("startedAt", 0))
    }

    /** 把 HTTP 结果翻译成用户能行动的一句话。 */
    fun parseStart(status: Int, body: String): RestartStart {
        val json = runCatching { JSONObject(body) }.getOrNull()
        val runId = json?.optString("runId")?.takeIf { it.isNotBlank() }
        return when (status) {
            202 -> RestartStart(runId = runId, message = "已开始重启电脑端")
            401 -> RestartStart(
                authRequired = true,
                message = if (json?.optString("error") == "no-cookie") {
                    // 手机端没拿到凭据（页面还没加载完，或后台被系统冻结过）
                    "没取到登录凭据：先在 App 里打开一次工作台，等对话界面出来再回来点重启"
                } else {
                    // 带了凭据但电脑端不认（登录态过期，或 Cookie 被清过）
                    "电脑端没通过登录校验：重新打开一次工作台完成登录，再回来点重启"
                },
            )
            403 -> RestartStart(message = "入口校验没通过：当前地址不是这台电脑的合法入口")
            409 -> RestartStart(busy = true, runId = runId, message = "电脑端正在重启中，等它跑完")
            429 -> RestartStart(
                retryAfterMs = json?.optLong("retryAfterMs", DEFAULT_RATE_LIMIT_MS) ?: DEFAULT_RATE_LIMIT_MS,
                message = "刚重启过，请稍等再试",
            )
            404 -> RestartStart(unsupported = true, message = "电脑端版本还不支持远程重启，先更新电脑端的远程访问服务")
            503 -> RestartStart(message = "电脑端服务当前不可达")
            else -> RestartStart(message = "重启请求失败（HTTP $status）")
        }
    }

    /**
     * 某一阶段该显示的那句话。
     *
     * 网关会带 `message`，但**不能只依赖它**：正在重启时 DSH 是死的，
     * 万一事件流在断线重连后只收到尾部、或者对方版本更老没带 message，
     * 界面就只剩一个空进度条。所以每个阶段都要有本地兜底文案。
     */
    fun describe(phase: RestartPhase, message: String): String {
        val text = message.trim()
        if (text.isNotEmpty()) return text
        return when (phase) {
            RestartPhase.ACCEPTED -> "已受理，正在关闭电脑端"
            RestartPhase.STOPPING -> "正在关闭电脑端…"
            RestartPhase.STOPPED -> "电脑端已停止"
            RestartPhase.LAUNCHING -> "正在启动电脑端…"
            RestartPhase.LISTENING -> "端口已监听，等它应答…"
            RestartPhase.READY -> "电脑端已应答"
            RestartPhase.DONE -> "重启完成"
            RestartPhase.FAILED -> "重启失败"
        }
    }

    /** 失败后要不要提示「可以再试一次」：限流和正在重启都不该让用户狂点。 */
    fun canRetry(start: RestartStart): Boolean = !start.busy && !start.authRequired
}
