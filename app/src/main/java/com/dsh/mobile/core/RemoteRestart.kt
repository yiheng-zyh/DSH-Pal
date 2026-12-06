package com.dsh.mobile.core

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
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
 *  3. **进度流没有超时。** 关停 + 启动 + 等端口，慢的时候 40 秒以上很正常，
 *     读超时按 8 秒算会让界面在半路「连接中断」，比不做还糟。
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

    /** 进度流专用：读超时关掉（0 = 不限），由 SSE 自己的心跳判断对方还活着。 */
    private val streamClient: OkHttpClient = OkHttpClient.Builder()
        .dns(DevelopmentDns)
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private fun url(profile: ConnectionProfile, path: String): String =
        profile.baseUrl.trimEnd('/') + RestartProtocol.PATH + path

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
     * 订阅进度。自动回放网关已经走过的阶段，所以「申请成功后才开始听」也不会漏
     * accepted→stopping 这几帧。收到 [RestartPhase.DONE]/[RestartPhase.FAILED] 即正常结束。
     */
    fun events(profile: ConnectionProfile, runId: String): Flow<RestartEvent> = flow {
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
                        if (event != null) {
                            emit(event)
                            if (event.phase.terminal) return@use
                        }
                    }
                    continue
                }
                // `:` 开头是注释/心跳（网关每 15 秒一次），直接丢。
                if (line.startsWith("data:")) buffer.append(line.removePrefix("data:").trim())
            }
        }
    }.flowOn(Dispatchers.IO)
}
