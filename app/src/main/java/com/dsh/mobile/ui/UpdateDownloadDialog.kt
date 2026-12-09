package com.dsh.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.dsh.mobile.core.ResourceLoad
import com.dsh.mobile.update.DownloadStage
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.basic.Card
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 独立的下载弹窗：**不离开当前页面**就能看到解析、下载、校验的完整过程。
 *
 * 为什么单独做（2026-12-08 按作者要求）：原来点「蓝奏云下载」会跳到全屏「更新与公告」页，
 * 用户刚在弹窗里做了决定，却被弹走 —— 看不到"它到底在动还是卡住了"，也没有任何阶段信息。
 * 而蓝奏云那条路要先解析分享页（几秒到十几秒），这段时间的沉默最容易被当成没反应。
 *
 * 阶段日志是**推导**出来的，不是另存一份状态：`stage` 已经表达了当前在做哪一步，
 * 再维护一份"日志列表"就会出现两处不一致（最典型：弹窗说在校验、后台其实已经失败）。
 */
@Composable
fun UpdateDownloadDialog(
    show: Boolean,
    stage: DownloadStage,
    fromVersion: String,
    toVersion: String,
    downloaded: Long,
    total: Long,
    message: String,
    /** 失败发生在哪一步（null = 不是失败态）。用来只给真正失败的那一步打叉。 */
    failedAt: DownloadStage? = null,
    onCancel: () -> Unit,
    onInstall: () -> Unit,
    onRetry: () -> Unit,
    onDismiss: () -> Unit,
) {
    if (!show) return
    val screenHeight = LocalConfiguration.current.screenHeightDp
    val percent = if (total > 0) (downloaded * 100 / total).coerceIn(0, 100).toInt() else 0
    val active = stage == DownloadStage.Resolving || stage == DownloadStage.Connecting ||
        stage == DownloadStage.Downloading || stage == DownloadStage.Verifying
    /** 仅失败态下有意义：解析/连接/下载/校验 中究竟哪一步断了。 */
    val failedStep = if (stage == DownloadStage.Failed) failedAt else null

    Dialog(onDismissRequest = { if (!active) onDismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Card(Modifier.padding(20.dp).widthIn(max = 460.dp).fillMaxWidth(), cornerRadius = 28.dp) {
            Column(Modifier.heightIn(max = (screenHeight - 56).coerceAtLeast(200).dp).padding(24.dp)) {
                Text(
                    when (stage) {
                        DownloadStage.Ready -> "更新已就绪"
                        DownloadStage.Failed -> "更新未完成"
                        DownloadStage.Idle -> "下载已取消"
                        else -> "正在更新"
                    },
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.height(4.dp))
                Text("$fromVersion → $toVersion", fontSize = 12.sp, color = MiuixTheme.colorScheme.onBackgroundVariant)
                Spacer(Modifier.height(16.dp))

                Column(Modifier.weight(1f, fill = false).heightIn(max = (screenHeight * .42f).dp).verticalScroll(rememberScrollState())) {
                    // 进度条：只有"在传字节"和之后才画。解析阶段没有总量，画一条 0% 的条
                    // 反而像卡死；那时用日志说明"正在解析"更诚实。
                    if (stage == DownloadStage.Downloading || stage == DownloadStage.Verifying || stage == DownloadStage.Ready) {
                        Box(Modifier.fillMaxWidth().height(6.dp).background(MiuixTheme.colorScheme.secondaryVariant, RoundedCornerShape(3.dp))) {
                            Box(Modifier.fillMaxWidth(percent / 100f).height(6.dp).background(MiuixTheme.colorScheme.primary, RoundedCornerShape(3.dp)))
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            if (total > 0) "$percent% · ${ResourceLoad.size(downloaded)} / ${ResourceLoad.size(total)}" else ResourceLoad.size(downloaded),
                            fontSize = 13.sp,
                        )
                        Spacer(Modifier.height(14.dp))
                    }
                    StepLine("解析下载地址", when {
                        stage == DownloadStage.Resolving -> StepState.Active
                        stage == DownloadStage.Idle -> StepState.Pending
                        stage == DownloadStage.Failed -> if (failedStep == DownloadStage.Resolving) StepState.Failed else StepState.Done
                        else -> StepState.Done
                    })
                    StepLine("连接服务器", when {
                        stage == DownloadStage.Connecting -> StepState.Active
                        stage == DownloadStage.Resolving || stage == DownloadStage.Idle -> StepState.Pending
                        stage == DownloadStage.Failed -> when (failedStep) {
                            DownloadStage.Resolving -> StepState.Pending
                            DownloadStage.Connecting -> StepState.Failed
                            else -> StepState.Done
                        }
                        else -> StepState.Done
                    })
                    StepLine("下载安装包", when {
                        stage == DownloadStage.Downloading -> StepState.Active
                        stage == DownloadStage.Resolving || stage == DownloadStage.Connecting || stage == DownloadStage.Idle -> StepState.Pending
                        stage == DownloadStage.Verifying || stage == DownloadStage.Ready -> StepState.Done
                        // 只标**真正失败的那一步**：判断依据是 failedAt，不是"已下字节 > 0"。
                        // 用字节数猜会把"下载断开"标成"校验也没过"，现象和原因对不上。
                        stage == DownloadStage.Failed -> if (failedStep == DownloadStage.Downloading) StepState.Failed else StepState.Done
                        else -> StepState.Pending
                    })
                    StepLine("校验 SHA-256", when {
                        stage == DownloadStage.Verifying -> StepState.Active
                        stage == DownloadStage.Ready -> StepState.Done
                        stage == DownloadStage.Failed -> if (failedStep == DownloadStage.Verifying) StepState.Failed else StepState.Pending
                        else -> StepState.Pending
                    })
                    StepLine("就绪，可安装", if (stage == DownloadStage.Ready) StepState.Done else StepState.Pending)
                    if (message.isNotBlank() && stage != DownloadStage.Downloading) {
                        Spacer(Modifier.height(10.dp))
                        Text(
                            message,
                            fontSize = 12.sp,
                            color = if (stage == DownloadStage.Failed) MiuixTheme.colorScheme.primary else MiuixTheme.colorScheme.onBackgroundVariant,
                        )
                    }
                }

                Spacer(Modifier.height(18.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    when (stage) {
                        DownloadStage.Ready -> {
                            Button(onClick = onDismiss, modifier = Modifier.weight(1f)) { Text("关闭", fontSize = 14.sp) }
                            Button(onClick = onInstall, modifier = Modifier.weight(1f), colors = ButtonDefaults.buttonColorsPrimary()) {
                                Text("安装更新", fontSize = 14.sp)
                            }
                        }
                        DownloadStage.Failed -> {
                            Button(onClick = onDismiss, modifier = Modifier.weight(1f)) { Text("关闭", fontSize = 14.sp) }
                            Button(onClick = onRetry, modifier = Modifier.weight(1f), colors = ButtonDefaults.buttonColorsPrimary()) {
                                Text("重试", fontSize = 14.sp)
                            }
                        }
                        DownloadStage.Idle -> {
                            Button(onClick = onDismiss, modifier = Modifier.weight(1f)) { Text("关闭", fontSize = 14.sp) }
                            Button(onClick = onRetry, modifier = Modifier.weight(1f), colors = ButtonDefaults.buttonColorsPrimary()) {
                                Text("重新下载", fontSize = 14.sp)
                            }
                        }
                        else -> {
                            Button(onClick = onCancel, modifier = Modifier.weight(1f)) { Text("取消下载", fontSize = 14.sp) }
                        }
                    }
                }
            }
        }
    }
}

private enum class StepState { Pending, Active, Done, Failed }

/** 一行阶段日志。符号按状态固定，避免同一状态出现两种写法。 */
@Composable
private fun StepLine(label: String, state: StepState) {
    val (symbol, color) = when (state) {
        StepState.Done -> "✓" to MiuixTheme.colorScheme.primary
        StepState.Active -> "•" to MiuixTheme.colorScheme.primary
        StepState.Failed -> "✕" to MiuixTheme.colorScheme.primary
        StepState.Pending -> "○" to MiuixTheme.colorScheme.onBackgroundVariant
    }
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
        Text(symbol, fontSize = 13.sp, color = color, modifier = Modifier.width(18.dp))
        Text(
            label,
            fontSize = 13.sp,
            color = if (state == StepState.Pending) MiuixTheme.colorScheme.onBackgroundVariant else MiuixTheme.colorScheme.onBackground,
        )
    }
}
