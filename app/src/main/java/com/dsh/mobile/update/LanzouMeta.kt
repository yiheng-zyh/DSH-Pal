package com.dsh.mobile.update

import android.content.Context
import com.dsh.mobile.core.AppLinks
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * 从蓝奏云固定文件夹里读**元数据**（`latest.json`）。
 *
 * 存在的理由：App 要判断"有没有新版"，必须先拿到版本号、包名、精确字节数与 sha256。
 * 这些原来只放在 GitHub（API / github.io）——而国内网络里这两条都可能不可达
 * （实测有网络把 `api.github.com` 解析到 127.0.0.1、`github.io` 直连超时）。
 * 元数据拿不到，蓝奏云里那个 APK 就永远点不到；所以元数据本身也必须走蓝奏云。
 *
 * 复用 [LanzouResolver]：它是现成的"文件夹页 → 文件页 → 直链"解析（含 JS 验证），
 * 这里只是把目标文件从 `.apk` 换成 `.json`，再把直链当文本读回来 —— 不新造一套解析。
 *
 * 失败一律返回 null（不抛）：调用方按"这条源不可用"继续降级到 GitHub，不能让整次
 * 检查因为蓝奏云抽风而失败。
 */
object LanzouMeta {
    private const val UA =
        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36"

    /** 元数据很小：超过 512 KB 一定不是我们放的那份，直接丢弃。 */
    private const val MAX_BYTES = 512 * 1024

    private val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    /**
     * 拉一次元数据文本；任何一步失败返回 null。
     *
     * @param context 只用于创建解析用的隐藏 WebView（内部会切主线程）
     */
    suspend fun fetch(context: Context): String? = withContext(Dispatchers.IO) {
        val resolved = runCatching {
            LanzouResolver.resolve(context, AppLinks.LANZOU_FOLDER, AppLinks.LANZOU_PASSWORD, AppLinks.LANZOU_META)
        }.getOrNull() ?: return@withContext null
        val (url, cookie) = resolved
        runCatching {
            val request = Request.Builder()
                .url(url)
                .header("User-Agent", UA)
                // 蓝奏云 CDN 有防盗链：不带 Referer 会被 edge 直接 `denied by http_custom`
                .header("Referer", "https://wwbvv.lanzoul.com/")
                .apply { if (cookie.isNotBlank()) header("Cookie", cookie) }
                .build()
            http.newCall(request).execute().use { response ->
                com.dsh.mobile.core.RunLog.info(
                    "Lanzou",
                    "meta http=${response.code} type=${response.header("content-type")?.take(40)} len=${response.body?.contentLength() ?: -1}",
                )
                if (response.code != 200) return@use null
                val body = response.body ?: return@use null
                if (body.contentLength() > MAX_BYTES) return@use null
                val text = body.string()
                // 蓝奏云在"文件被删除/审核中"时会回一段 HTML 错误页而不是 404，
                // 用首字符兜一下，别把 HTML 交给 JSON 解析器去猜。
                if (text.length > MAX_BYTES || !text.trimStart().startsWith("{")) null else text
            }
        }.getOrNull()
    }
}
