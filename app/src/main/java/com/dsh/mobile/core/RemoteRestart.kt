package com.dsh.mobile.core

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * 手机端 → 网关的 `/pal-control` 接口客户端。
 *
 * 三点刻意的设计：
 *  1. **不经过 DSH，只经过网关。** 重启期间 DSH 是死的，任何走 `/api` 的通道都会
 *     在关键时刻 503。网关是独立进程，正好活在「DSH 死了但机器还在」这段窗口里。
 *  2. **鉴权靠 WebView 的 Cookie。** 网关会把它原样转发给 DSH 的一个需要鉴权的 RPC，
 *     只有 DSH 认可（200）才放行。所以这里必须带上 [cookie] —— 由界面从
 *     `CookieManager` 取当前页面的 Cookie 传进来。这样重启权限 == 已经登录的权限，
 *     没有给陌生人新开一个「重启别人电脑」的口子。
 *  3. **进度流靠心跳判活，断了就重连。** 关停 + 启动 + 等端口，慢的时候 40 秒
 *     以上很正常，读超时不能按 8 秒算（界面会在半路「连接中断」）；但也不能不限
 *     ——链路被黑洞时 read 会永远阻塞。取 40 秒（网关心跳 15 秒），超时即重连，
 *     网关会回放全部阶段，UI 追上进度。
 */
object RemoteRestart {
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
     * 进度流专用：读超时必须**大于网关心跳间隔（15 秒）**、又不能是 0。
     *
     * 真机踩坑：readTimeout=0（不限）时，连接被移动网络/公网中继「黑洞」
     * （不发 FIN/RST、双方都以为还活着）的话，read 会永远阻塞 —— 心跳收不到、
     * 超时不存在、重连永远不触发，界面就永久停在「已受理」。
     * 40 秒没收到任何字节（含心跳）= 链路已死，交给重连。
     */
    private val streamClient: OkHttpClient = OkHttpClient.Builder()
        .dns(DevelopmentDns)
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(40, TimeUnit.SECONDS)
        .build()

    private fun url(profile: ConnectionProfile, path: String): String =
        profile.baseUrl.trimEnd('/') + RestartProtocol.PATH + path

    /**
     * 取 DSH 登录凭据时该用哪个 URL。
     *
     * **必须带 `/remote/api/...` 这段路径**：DSH 的登录 Cookie 是路径受限的，
     * 用 origin（路径 `/`）去问 `CookieManager` 只会拿到空串 —— 这正是一次真机
     * 试重启时报「手机端还没登录」的原因（页面明明已经登录了）。
     * 项目里的性能面板（ComputerPerformance）一直用的是这个 URL，照着抄就对了。
     */
    fun cookieUrl(baseUrl: String): String = baseUrl.trimEnd('/') + "/remote/api/session/list"

    /**
     * 尽量取到能通过 DSH 鉴权的 Cookie。
     *
     * 先按接口路径取（正常情况）；取不到再退回 origin（有些版本把 Cookie 挂在根路径上）。
     * 两个都空就如实返回空串，让上层给「重新打开一次工作台」的提示，而不是撒谎。
     */
    fun readCookie(baseUrl: String): String {
        val manager = android.webkit.CookieManager.getInstance()
        val primary = runCatching { manager.getCookie(cookieUrl(baseUrl)) }.getOrNull().orEmpty()
        if (primary.isNotBlank()) return primary
        return runCatching { manager.getCookie(baseUrl.trimEnd('/') + "/") }.getOrNull().orEmpty()
    }

    /** 发起一次重启。返回结果里已经翻译好了「为什么没成功、用户该干什么」。 */
    suspend fun start(profile: ConnectionProfile, cookie: String): RestartStart =
        withContext(Dispatchers.IO) {
            val request = Request.Builder()
                .url(url(profile, "/restart"))
                .post("{}".toRequestBody(jsonMedia))
                .apply { if (cookie.isNotBlank()) header("Cookie", cookie) }
                .build()
            runCatching {
                client.newCall(request).execute().use { response ->
                    val body = response.peekBody(8192).string()
                    RunLog.info("Restart", "start result=${response.code}")
                    RestartProtocol.parseStart(response.code, body)
                }
            }.getOrElse {
                RunLog.warn("Restart", "start failed reason=${it.javaClass.simpleName}")
                RestartStart(message = "连不上电脑端的远程访问服务，检查网络或隧道")
            }
        }

    /**
     * 「我点了重启，但没收到网关的受理回执」时的对账：查网关有没有正在进行、
     * 且是本次点击之后才开始的重启。
     *
     * 真机实测过：移动网络上 POST /restart 迟到 8 秒才到网关，App 的 12 秒
     * callTimeout 先到，界面报「连不上」——但电脑端其实已经开始重启了。
     * 这个函数把那种「假失败」接回正常进度。
     *
     * 只认 [clickedAtMs] 前 60 秒内开始的 run：更早的是上一轮的结果，不能冒充本次。
     */
    suspend fun liveRun(profile: ConnectionProfile, cookie: String, clickedAtMs: Long): RestartStart? =
        withContext(Dispatchers.IO) {
            val request = Request.Builder()
                .url(url(profile, "/status"))
                .get()
                .apply { if (cookie.isNotBlank()) header("Cookie", cookie) }
                .build()
            runCatching {
                client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) return@use null
                    val snapshot = RestartProtocol.parseStatus(response.peekBody(8192).string()) ?: return@use null
                    if (snapshot.startedAt < clickedAtMs - 60_000) return@use null
                    RestartStart(runId = snapshot.runId, message = "已开始重启电脑端")
                }
            }.getOrNull()
        }

    /**
     * 订阅进度。自动回放网关已经走过的阶段，所以「申请成功后才开始听」也不会漏
     * accepted→stopping 这几帧。收到 [RestartPhase.DONE]/[RestartPhase.FAILED] 即正常结束。
     *
     * 手机这一跳（移动网络 + 公网中继）会在重启中途静默断流——真机实测 SSE 在
     * accepted 之后就无声结束过一次，界面永远停在「已受理」。所以这里带重连：
     * 断了隔 2 秒重新订阅，网关会重新回放全部阶段；用 seq 过滤已见过的帧，
     * 进度只进不退。总时长 150 秒封顶，超时才把异常抛给界面显示「进度连接中断」。
     */
    fun events(profile: ConnectionProfile, runId: String): Flow<RestartEvent> = flow {
        // 实测量级：一次重启最长 80~140 秒（含等端口），加上黑洞检测的 40 秒，
        // 240 秒封顶才不至于把「还在跑」误判成「中断」。
        val deadlineMs = System.currentTimeMillis() + 240_000
        var lastSeq = -1
        while (true) {
            var lost: IOException? = null
            try {
                val request = Request.Builder()
                    .url(url(profile, "/events?run=" + runId))
                    .get()
                    .header("Accept", "text/event-stream")
                    .build()
                streamClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) throw IOException("events HTTP " + response.code)
                    val source = response.body?.source() ?: throw IOException("events body missing")
                    val buffer = StringBuilder()
                    while (true) {
                        val line = source.readUtf8Line() ?: break
                        if (line.isEmpty()) {
                            if (buffer.isNotEmpty()) {
                                val event = RestartProtocol.parseEvent(buffer.toString())
                                buffer.setLength(0)
                                if (event != null && event.seq > lastSeq) {
                                    lastSeq = event.seq
                                    emit(event)
                                    if (event.phase.terminal) return@flow
                                }
                            }
                            continue
                        }
                        // `:` 开头是注释/心跳（网关每 15 秒一次），直接丢。
                        if (line.startsWith("data:")) buffer.append(line.removePrefix("data:").trim())
                    }
                }
            } catch (io: IOException) {
                lost = io
            }
            // 到这里说明流断了（对端关闭或网络错），但还没收到终态。
            if (System.currentTimeMillis() >= deadlineMs) {
                throw lost ?: IOException("events stream ended without a terminal phase")
            }
            delay(2_000)
        }
    }.flowOn(Dispatchers.IO)
}
