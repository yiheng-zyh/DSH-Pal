package com.dsh.mobile.ui.screen

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.dsh.mobile.core.ConnectionProfile
import com.dsh.mobile.core.RemoteRestart
import com.dsh.mobile.core.RestartPhase
import com.dsh.mobile.core.RestartProtocol
import com.dsh.mobile.core.RunLog
import com.dsh.mobile.core.SettingsStore
import com.dsh.mobile.ui.theme.LocalDshAccents
import kotlinx.coroutines.launch
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.Card
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 「重启电脑端」窗口 —— 人在外面、电脑端 DSH 卡住或刚装完插件时的唯一出口。
 *
 * 为什么要有进度，而且必须是**真进度**：
 *  - 这个动作会把用户唯一的工作入口先关掉再打开，中间十几秒什么都连不上。
 *    如果只转个圈，用户分不清「在重启」「已经失败」「手机断网了」，
 *    最可能的反应是反复点、或者直接杀 App —— 那才会真的把链路弄丢。
 *  - 进度由**网关**推（它比 DSH 活得久），所以 DSH 关掉的那一刻进度还在走，
 *    用户能看到「已停止 → 正在启动 → 端口已监听 → 已应答」，知道它还活着。
 *  - 完成后**不用用户做任何操作**：ShellScreen 的健康循环会自己重连，
 *    这里只负责把结果说清楚。
 */
@Composable
fun RemoteRestartDialog(
    settings: SettingsStore,
    onDismiss: () -> Unit,
) {
    val profile = remember {
        settings.activeProfile
            ?: settings.currentBaseUrl.takeIf { it.isNotBlank() }?.let {
                ConnectionProfile(id = "current", label = "当前入口", kind = ConnectionProfile.Kind.CUSTOM, baseUrl = it)
            }
    }
    var starting by remember { mutableStateOf(false) }
    var phase by remember { mutableStateOf<RestartPhase?>(null) }
    var lines by remember { mutableStateOf<List<String>>(emptyList()) }
    var failure by remember { mutableStateOf("") }
    // 已经发起过就不再自动发起，避免重组（旋转/换主题）时又重启一次。
    var requested by remember { mutableStateOf(false) }
    // 记住窗口自己的作用域：离开窗口时协程随之取消，不会留下野 scope 继续发请求。
    val scope = rememberCoroutineScope()

    fun restart() {
        if (starting) return
        starting = true
        failure = ""
        lines = emptyList()
        phase = null
        requested = true
        // Cookie 只能在主线程取（WebView 的 CookieManager 就是这么个脾气）。
        // 取哪个 URL 由 RemoteRestart 统一决定：必须带 /remote/api 前缀，
        // 否则 DSH 的路径受限 Cookie 取回来是空串（真机上已经踩过）。
        val origin = profile?.baseUrl.orEmpty()
        val cookie = RemoteRestart.readCookie(origin)
        RunLog.info("Restart", "dialog request origin=${com.dsh.mobile.core.ConnectionAddress.origin(origin) ?: "?"} cookie=${if (cookie.isBlank()) "empty" else "present"}")
        scope.launch {
            val target = profile
            if (target == null) {
                starting = false
                failure = "还没有连过电脑端，先用扫码/地址连一次再回来"
                return@launch
            }
            val clickedAt = System.currentTimeMillis()
            var start = RemoteRestart.start(target, cookie)
            if (!start.ok) {
                // 「连不上」可能只是响应没按时回来 —— 请求其实已经让网关开始重启了
                // （真机实测：移动网络上 POST 迟到 8 秒，App 12 秒超时，重启却真在执行）。
                // 查一次网关状态，有本次点击触发的 run 就照常订阅进度，不给假失败。
                val live = RemoteRestart.liveRun(target, cookie, clickedAt)
                if (live != null) start = live
            }
            if (!start.ok) {
                starting = false
                failure = start.message
                return@launch
            }
            lines = listOf("已受理，正在关闭电脑端")
            phase = RestartPhase.ACCEPTED
            runCatching {
                RemoteRestart.events(target, start.runId!!).collect { event ->
                    phase = event.phase
                    val text = RestartProtocol.describe(event.phase, event.message)
                    if (lines.lastOrNull() != text) lines = lines + text
                }
            }.onFailure {
                // 流断了不代表重启失败：可能只是这一跳网络抖了。
                // 明确说出来，别让用户以为电脑端又挂了。
                failure = "进度连接中断（重启可能仍在进行）。等界面自己恢复即可，不用重复点。"
            }
            starting = false
        }
    }

    LaunchedEffect(Unit) {
        // 打开窗口**不**自动重启：一次误触就是 40 秒断线 + 正在跑的任务中断。
        // 用户点「开始重启」才算表态（真机上这个入口很容易被当成"查看状态"点开）。
        if (!requested) starting = false
    }

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Card(Modifier.fillMaxWidth(0.92f)) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("重启电脑端 DSH", fontSize = 17.sp, fontWeight = FontWeight.Medium)
                Text(
                    "会先关闭电脑端的 DSH，再把它重新拉起来（约 10–40 秒）。" +
                        "这期间手机端会短暂断开，完成后会自己接上，不用手动操作。",
                    fontSize = 12.sp,
                    color = MiuixTheme.colorScheme.onBackgroundVariant,
                )

                val current = phase
                if (current != null) {
                    Text(
                        RestartProtocol.describe(current, ""),
                        fontSize = 13.sp,
                        color = LocalDshAccents.current.accent,
                    )
                    // 自绘进度条：项目只用 Miuix + foundation，不引 material3。
                    Box(
                        Modifier.fillMaxWidth().height(4.dp)
                            .background(MiuixTheme.colorScheme.secondaryVariant, RoundedCornerShape(2.dp)),
                    ) {
                        Box(
                            Modifier.fillMaxWidth(current.progress / 100f).height(4.dp)
                                .background(LocalDshAccents.current.accent, RoundedCornerShape(2.dp)),
                        )
                    }
                }

                if (lines.isNotEmpty()) {
                    Column(
                        Modifier.fillMaxWidth().height(if (lines.size > 4) 108.dp else (lines.size * 26).dp)
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        lines.forEach { line ->
                            Text("· $line", fontSize = 11.sp, color = MiuixTheme.colorScheme.onBackgroundVariant)
                        }
                    }
                }

                if (failure.isNotBlank()) {
                    Text(failure, fontSize = 11.sp, color = LocalDshAccents.current.accent)
                }

                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(
                        onClick = onDismiss,
                        modifier = Modifier.weight(1f),
                    ) { Text(if (phase == RestartPhase.DONE || failure.isNotBlank()) "关闭" else "先不重启", fontSize = 14.sp) }
                    when {
                        // 还没开始：主按钮是「开始重启」，用户明确表态才动手。
                        phase == null && failure.isBlank() -> Button(
                            onClick = { restart() },
                            enabled = !starting,
                            modifier = Modifier.weight(1f),
                        ) { Text(if (starting) "正在发起…" else "开始重启", fontSize = 14.sp) }
                        // 失败后可以重来（限流/未登录这两类在 canRetry 里已经排除掉提示）。
                        failure.isNotBlank() && phase != RestartPhase.DONE -> Button(
                            onClick = { restart() },
                            enabled = !starting,
                            modifier = Modifier.weight(1f),
                        ) { Text("再试一次", fontSize = 14.sp) }
                    }
                }
            }
        }
    }
}
