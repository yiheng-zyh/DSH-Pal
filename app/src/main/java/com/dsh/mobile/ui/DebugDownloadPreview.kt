package com.dsh.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.dsh.mobile.core.AppLinks
import com.dsh.mobile.core.UpdateDownload
import com.dsh.mobile.update.DownloadStage
import com.dsh.mobile.update.LanzouMeta
import com.dsh.mobile.update.LanzouResolver
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 仅 DEBUG 构建的更新链路预览与**真实链路测试**（`--ez debug_download_preview true` 进入）。
 *
 * 两个用途：
 *  1. 把下载弹窗的各阶段渲染出来，核对排版与文案（它需要"有更高版本"才能自然触发，
 *     而版本号发版前冻结，所以只能这样看）；
 *  2. **真跑一遍蓝奏云**：读固定文件夹里的 `latest.txt`、解析 APK 直链、下载并校验 SHA-256。
 *     这条链路是给国内用户用的主路径，必须有办法在发版前验证，否则只能等用户当试验品。
 *     APK 只下到 cache 目录做校验，不安装、不替换任何东西。
 *
 * Release 构建里这条路径不可达（MainActivity 用 BuildConfig.DEBUG 拦住）。
 */
@Composable
fun DebugDownloadPreviewScreen(onBack: () -> Unit, autoRun: Boolean = false) {
    /** 一个可查看的假状态。failedAt 用来演示"只给失败的那一步打叉"。 */
    data class Case(
        val title: String,
        val stage: DownloadStage,
        val bytes: Long,
        val message: String,
        val failedAt: DownloadStage? = null,
    )

    val cases = listOf(
        Case("解析下载地址（Resolving）", DownloadStage.Resolving, 0L, "正在从蓝奏云解析下载地址…"),
        Case("连接服务器（Connecting）", DownloadStage.Connecting, 0L, "正在连接服务器…"),
        Case("下载中 39%（Downloading）", DownloadStage.Downloading, 33_000_000L, "正在下载安装包…"),
        Case("校验中（Verifying）", DownloadStage.Verifying, 84_911_859L, "正在校验安装包…"),
        Case("已就绪（Ready）", DownloadStage.Ready, 84_911_859L, "下载完成，校验通过，可以安装"),
        Case("失败·下载断开（Failed）", DownloadStage.Failed, 12_000_000L, "下载中断，请检查网络后重试", DownloadStage.Downloading),
        Case("失败·校验不符（Failed）", DownloadStage.Failed, 84_911_859L, "安装包校验不一致，未进入安装", DownloadStage.Verifying),
        Case("已取消（Idle）", DownloadStage.Idle, 0L, "下载已取消，可重新下载"),
    )
    var opened by remember { mutableStateOf<Int?>(null) }
    var showPrompt by remember { mutableStateOf(false) }

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var metaText by remember { mutableStateOf("") }
    var downloadText by remember { mutableStateOf("") }
    var downloaded by remember { mutableStateOf(0L) }

    // 熄屏/自动化调试用：`--ez debug_lanzou_autotest true` 启动即自动拉一次镜像元数据，
    // 结果打 logcat（`adb logcat -s DshRun:LanzouTest`），不需要点屏幕。
    suspend fun fetchMetadata(): Pair<String?, Long> = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        val started = System.currentTimeMillis()
        val text = runCatching {
            val client = OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .build()
            val request = Request.Builder()
                .url(AppLinks.METADATA_MIRRORS.first())
                .header("User-Agent", "DSH-Pal/${com.dsh.mobile.BuildConfig.VERSION_NAME}")
                .build()
            client.newCall(request).execute().use { response ->
                if (response.code != 200) null else response.body?.string()
            }
        }.getOrNull()
        text to (System.currentTimeMillis() - started)
    }

    LaunchedEffect(autoRun) {
        if (!autoRun) return@LaunchedEffect
        busy = true
        metaText = "自动测试：拉镜像元数据…"
        val (text, cost) = fetchMetadata()
        val version = runCatching { JSONObject(text ?: "").optString("version") }.getOrNull()
        metaText = if (text == null) "镜像元数据失败（${cost}ms）" else "成功（${cost}ms，${text.length} 字节，version=$version）"
        com.dsh.mobile.core.RunLog.info("LanzouTest", "mirror ok=${text != null} cost=${cost}ms len=${text?.length ?: 0} version=$version")
        busy = false
    }

    Column(Modifier.fillMaxSize().padding(20.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("更新链路预览（仅调试包）", fontSize = 18.sp)
        Text(
            "① 读国内镜像里的元数据（自动更新的主链路）；② 解析蓝奏云 APK 直链并下载校验（诊断用，只校验不安装）。",
            fontSize = 12.sp,
            color = MiuixTheme.colorScheme.onBackgroundVariant,
        )

        Button(
            onClick = {
                scope.launch {
                    busy = true
                    metaText = "拉镜像元数据…"
                    val (text, cost) = fetchMetadata()
                    val version = runCatching { JSONObject(text ?: "").optString("version") }.getOrNull()
                    metaText = if (text == null) {
                        "失败：镜像元数据拉不到（检查 gh-proxy / jsdelivr 是否可达）"
                    } else {
                        "成功（${cost}ms，${text.length} 字节，version=$version）\n" + text.replace("\n", " ").take(140)
                    }
                    busy = false
                }
            },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColorsPrimary(),
        ) { Text("① 读取元数据（国内镜像）", fontSize = 14.sp) }

        if (metaText.isNotBlank()) {
            Text(metaText, fontSize = 11.sp, color = MiuixTheme.colorScheme.onBackgroundVariant)
        }

        Button(
            onClick = {
                scope.launch {
                    busy = true
                    downloaded = 0L
                    downloadText = "解析 latest.txt…"
                    try {
                        val text = LanzouMeta.fetch(context) ?: error("latest.txt 解析失败")
                        val json = JSONObject(text)
                        val apkName = json.optString("apkName").ifBlank { "DSH-Pal-0.1.6.apk" }
                        val size = json.optLong("sizeBytes")
                        val sha = json.optString("sha256")
                        downloadText = "解析 $apkName 的直链…"
                        val resolved = LanzouResolver.resolve(context, AppLinks.LANZOU_FOLDER, AppLinks.LANZOU_PASSWORD, apkName)
                            ?: error("APK 直链解析失败")
                        downloadText = "下载中…"
                        val client = OkHttpClient.Builder()
                            .connectTimeout(15, TimeUnit.SECONDS)
                            .readTimeout(60, TimeUnit.SECONDS)
                            .build()
                        val request = Request.Builder()
                            .url(resolved.first)
                            .header("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36")
                            .apply { if (resolved.second.isNotBlank()) header("Cookie", resolved.second) }
                            .build()
                        client.newCall(request).execute().use { response ->
                            if (response.code != 200) error("HTTP ${response.code}")
                            val body = response.body ?: error("响应为空")
                            val dir = File(context.cacheDir, "lanzou-test").apply { mkdirs() }
                            var last = 0L
                            val file = UpdateDownload.receive(body.byteStream(), dir, size, sha, { false }) { bytes ->
                                val now = System.currentTimeMillis()
                                if (now - last >= 400) {
                                    last = now
                                    downloaded = bytes
                                }
                            }
                            downloaded = file.length()
                            downloadText = "完成：${file.length()} 字节，SHA-256 匹配 ✓（$apkName）"
                        }
                    } catch (error: Exception) {
                        downloadText = "失败：${error.message?.take(180)}"
                    } finally {
                        busy = false
                    }
                }
            },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColorsPrimary(),
        ) { Text("② 下载并校验 APK（蓝奏云）", fontSize = 14.sp) }

        if (downloadText.isNotBlank()) {
            Text(
                if (downloaded > 0 && busy) "已下载 ${downloaded / 1024 / 1024} MB · $downloadText" else downloadText,
                fontSize = 11.sp,
                color = MiuixTheme.colorScheme.onBackgroundVariant,
            )
        }

        Spacer(Modifier.height(10.dp))
        Text("弹窗外观（假数据）", fontSize = 13.sp)
        // 更新提示弹窗的强制态：不用去改网关版本号就能核对"强制更新"这套文案。
        Button(
            onClick = { showPrompt = true },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("更新提示弹窗（网关强制更新）", fontSize = 14.sp) }
        cases.forEachIndexed { index, case ->
            Button(
                onClick = { opened = index },
                modifier = Modifier.fillMaxWidth(),
            ) { Text(case.title, fontSize = 14.sp) }
        }
        Button(onClick = onBack, modifier = Modifier.fillMaxWidth()) { Text("退出", fontSize = 14.sp) }
    }

    if (showPrompt) {
        UpdatePromptDialog(
            show = true,
            version = "0.1.7",
            notes = "预览用示例文案。\n\n新增\n\n· 示例条目\n\n调整\n\n· 示例条目",
            hasUpdate = true,
            canGithub = true,
            canLanzou = true,
            message = "",
            // known=true 且没有版本号 = 0.1.0 之前的网关 → 走"强制更新"分支。
            gateway = com.dsh.mobile.core.GatewayUpdate.Snapshot(known = true, version = null, remoteUpgrade = false),
            gatewayBusy = false,
            gatewayMessage = "",
            onGithub = { showPrompt = false },
            onLanzou = { showPrompt = false },
            onIssue = { showPrompt = false },
            onDismiss = { showPrompt = false },
            onGatewayUpgrade = { showPrompt = false },
            onGatewaySteps = { showPrompt = false },
        )
    }

    opened?.let { index ->
        val case = cases[index]
        UpdateDownloadDialog(
            show = true,
            stage = case.stage,
            fromVersion = "0.1.6",
            toVersion = "0.1.7",
            downloaded = case.bytes,
            total = 84_911_859L,
            message = case.message,
            failedAt = case.failedAt,
            onCancel = { opened = null },
            onInstall = { opened = null },
            onRetry = { opened = null },
            onDismiss = { opened = null },
        )
    }
}
