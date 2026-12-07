package com.dsh.mobile.ui.screen

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.dsh.mobile.core.RunLog
import com.dsh.mobile.core.SettingsStore
import com.dsh.mobile.core.WebViewUpdate
import com.dsh.mobile.ui.theme.LocalDshAccents
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.Card
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 「系统 WebView 版本过低」的全屏提醒。
 *
 * 为什么做成覆盖窗口而不是页面里的一行小字：这时候**页面本身就是白屏**，
 * 用户能在界面上看到的只有我们自己的壳，提示必须压在最上层、并且给出唯一的两条出路
 * （去升级 / 退出），否则他会以为 App 坏了。
 *
 * 两个按钮的语义：
 *  - 「去升级」：打开**官方**商店页面（`market://` 深链，没有商店退回网页），
 *    之后进入等待态并每 2 秒复查版本；装完自动关窗并刷新页面。
 *  - 「退出」：关掉这个提醒并把「本次版本」记下来（同一版本不再反复弹）。
 *    不退出 App —— 用户可能只是想先看看别的入口；真要退出他自己按返回。
 */
@Composable
fun WebViewTooOldDialog(
    settings: SettingsStore,
    info: WebViewUpdate.Info,
    onReload: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    var waiting by remember { mutableStateOf(false) }
    var waited by remember { mutableStateOf(0) }
    var note by remember { mutableStateOf<String?>(null) }
    val baseline = remember(info) { info }
    // 留一行证据：用户反馈「没弹窗」时，日志里能直接看到到底弹没弹、什么版本。
    LaunchedEffect(info.versionName) {
        RunLog.info(
            "WebView",
            "too-old dialog shown major=${info.chromeMajor} version=${info.versionName} updatable=${info.updatable}",
        )
    }

    LaunchedEffect(waiting) {
        if (!waiting) return@LaunchedEffect
        waited = 0
        while (waiting && waited < 300) {
            kotlinx.coroutines.delay(2000)
            waited += 2
            val now = WebViewUpdate.info(context)
            if (WebViewUpdate.upgraded(baseline, now)) {
                waiting = false
                RunLog.info("WebView", "webview upgraded to ${now?.chromeMajor ?: 0}; reload page")
                settings.webViewPromptDismissedVersion = now?.versionName.orEmpty()
                onReload()
                onDismiss()
            }
        }
        if (waiting) {
            waiting = false
            note = "还没检测到版本变化。若商店显示「已是最新」或「不兼容」，" +
                "说明这台机型的 WebView 只能随系统更新 —— 可以把诊断信息发给开发者。"
        }
    }

    Dialog(
        onDismissRequest = { /* 强制二选一：点外部不关闭，避免用户以为已经处理过 */ },
        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnBackPress = false),
    ) {
        Card(Modifier.fillMaxWidth(0.94f)) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("系统 WebView 版本过低", fontSize = 18.sp, fontWeight = FontWeight.Medium)
                Text(
                    "这台手机的 WebView 是 Chrome ${info.chromeMajor}，而 DSH 界面需要 " +
                        "Chrome ${WebViewUpdate.REQUIRED_MAJOR} 或更高。版本过低时页面会白屏，" +
                        "不是网络问题，也不是 App 坏了。",
                    fontSize = 13.sp,
                    color = MiuixTheme.colorScheme.onBackgroundVariant,
                )
                Text(info.summary, fontSize = 12.sp, color = LocalDshAccents.current.accent)

                if (waiting) {
                    Text("正在等待安装完成…已等待 $waited 秒", fontSize = 12.sp)
                    val transition = androidx.compose.animation.core.rememberInfiniteTransition(label = "wv-old")
                    val fraction by transition.animateFloat(
                        initialValue = 0.15f,
                        targetValue = 0.9f,
                        animationSpec = androidx.compose.animation.core.infiniteRepeatable(
                            animation = androidx.compose.animation.core.tween(900),
                            repeatMode = androidx.compose.animation.core.RepeatMode.Reverse,
                        ),
                        label = "wv-old-fraction",
                    )
                    Box(
                        Modifier.fillMaxWidth().height(4.dp).background(
                            MiuixTheme.colorScheme.secondaryVariant,
                            androidx.compose.foundation.shape.RoundedCornerShape(2.dp),
                        ),
                    ) {
                        Box(
                            Modifier.fillMaxWidth(fraction).height(4.dp).background(
                                LocalDshAccents.current.accent,
                                androidx.compose.foundation.shape.RoundedCornerShape(2.dp),
                            ),
                        )
                    }
                }
                note?.let { Text(it, fontSize = 11.sp, color = MiuixTheme.colorScheme.onBackgroundVariant) }

                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(
                        onClick = {
                            if (waiting) {
                                onDismiss()
                                return@Button
                            }
                            settings.webViewPromptDismissedVersion = info.versionName
                            onDismiss()
                        },
                        modifier = Modifier.weight(1f),
                    ) { Text(if (waiting) "先不升级" else "退出", fontSize = 14.sp) }

                    Button(
                        onClick = {
                            if (!info.updatable) {
                                // 没有商店就不给假入口：如实说明，并把诊断信息摊给用户。
                                note = if (info.systemApp) {
                                    "这台机型的 WebView 由系统提供、且没有应用商店，无法单独安装新版本。" +
                                        "可尝试系统更新，或换一台 WebView ≥ ${WebViewUpdate.REQUIRED_MAJOR} 的设备。"
                                } else {
                                    "没有找到可用的官方更新渠道。"
                                }
                                return@Button
                            }
                            val intent = WebViewUpdate.updateIntent(context, info.packageName)
                            if (intent == null) {
                                note = "没有找到可用的官方更新渠道。"
                                return@Button
                            }
                            runCatching { context.startActivity(intent) }
                            waiting = true
                            note = null
                        },
                        enabled = true,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(if (info.updatable) "去升级" else "无法自动升级", fontSize = 14.sp)
                    }
                }
            }
        }
    }
}
