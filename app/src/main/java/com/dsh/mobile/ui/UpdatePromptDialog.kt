package com.dsh.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.dsh.mobile.core.GatewayUpdate
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.basic.Card
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 启动时的版本弹窗，分两栏：**电脑端网关**与**手机 App**。
 *
 * 为什么拆成两栏（2026-12-08 按作者要求）：
 * 过去只有一栏「发现新版本 X」，用户会把「电脑端要升级」和「App 要升级」当成同一件事，
 * 而两者的升级动作完全不同（一个在电脑上、一个在手机上）。分开写之后，
 * 每一栏都能给出自己的当前版本、目标版本和操作入口，不会再指错方向。
 *
 * 三种状态共用这一个界面：
 *  - 网关低于最低要求 → 标题「需要更新」，网关栏标「强制更新」，强制提示（软强制：每次启动都弹，只能当次「取消」）；
 *  - 只有 App 有新版 → 保持原来的「发现新版本 X」；
 *  - 都没有新版 → 「本次更新说明」，只展示内容、不给下载入口。
 *
 * 远端通道不可用时把对应按钮置灰而不是隐藏：让用户知道本版只有另一条通道。
 */
@Composable
fun UpdatePromptDialog(
    show: Boolean,
    version: String,
    notes: String,
    hasUpdate: Boolean,
    canGithub: Boolean,
    canLanzou: Boolean,
    message: String,
    onGithub: () -> Unit,
    onLanzou: () -> Unit,
    onIssue: () -> Unit,
    onDismiss: () -> Unit,
    gateway: GatewayUpdate.Snapshot? = null,
    gatewayBusy: Boolean = false,
    gatewayMessage: String = "",
    onGatewayUpgrade: () -> Unit = {},
    onGatewaySteps: () -> Unit = {},
) {
    if (!show) return
    val screenHeight = LocalConfiguration.current.screenHeightDp
    val gatewayRequired = gateway?.belowMinimum == true
    val gatewayNewer = gateway?.newerExists == true
    val showGateway = gateway != null && (gatewayRequired || gatewayNewer)
    // 网关"强制更新"且 App 没有新版时，不要再把 App 本版的说明塞进来 ——
    // 那会让用户以为两个都要装，把唯一该做的事（升级电脑端）淹没掉。
    val showApp = hasUpdate || (notes.isNotBlank() && !gatewayRequired)

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Card(Modifier.padding(20.dp).widthIn(max = 460.dp).fillMaxWidth(), cornerRadius = 28.dp) {
            Column(Modifier.heightIn(max = (screenHeight - 56).coerceAtLeast(200).dp).padding(24.dp)) {
                Text(
                    when {
                        gatewayRequired -> "需要更新"
                        hasUpdate -> "发现新版本 $version"
                        else -> "本次更新说明"
                    },
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    when {
                        gatewayRequired && hasUpdate -> "电脑端与手机端各有一项待更新"
                        gatewayRequired -> "电脑端网关版本过低，部分功能不可用"
                        hasUpdate -> "当前版本低于最新发布版"
                        else -> "已安装 $version，以下是这一版改了什么"
                    },
                    fontSize = 12.sp,
                    color = MiuixTheme.colorScheme.onBackgroundVariant,
                )
                Spacer(Modifier.height(14.dp))

                // 滚动区用 weight(1f) 吃掉中间全部剩余空间：
                // 早先是 weight(1f, fill=false) + heightIn(max=.58)，内容一长（真实更新日志就是长的）
                // 底部那两个下载按钮会被挤到滚动区边缘、只露半截 —— 用户根本看不到下载入口。
                // 现在结构是「标题固定 / 中间滚动 / 操作按钮固定」，两栏多长都不影响按钮可见。
                Box(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        val snapshot = gateway
                        // 判空就地做：`showGateway` 这种派生变量会让编译器把非空性
                        // 和条件绑在一起，反而多出一条"条件恒真"的警告。
                        if (snapshot != null && (snapshot.belowMinimum || snapshot.newerExists)) {
                            GatewaySection(
                                gateway = snapshot,
                                busy = gatewayBusy,
                                message = gatewayMessage,
                                onUpgrade = onGatewayUpgrade,
                                onSteps = onGatewaySteps,
                            )
                        }
                        if (showApp) {
                            AppSection(
                                version = version,
                                notes = notes.ifBlank { "新版本内容请见发布页。" },
                                hasUpdate = hasUpdate,
                                canGithub = canGithub,
                                canLanzou = canLanzou,
                                onGithub = onGithub,
                                onLanzou = onLanzou,
                            )
                        }
                    }
                }

                if (message.isNotBlank()) {
                    Spacer(Modifier.height(10.dp))
                    Text(message, fontSize = 12.sp, color = MiuixTheme.colorScheme.primary)
                }
                Spacer(Modifier.height(18.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(onClick = onIssue, modifier = Modifier.weight(1f)) { Text("提 Issue", fontSize = 14.sp) }
                    // 出口按钮按界面文案规范统一为「取消」/「知道了」：
                    // 「稍后」这类临时性说法既口语、又让用户以为系统会替他一直记着。
                    // 语义仍是软强制：只关本次，不写「已看过」，下次启动还会提示。
                    // 不阻断进入工作台 —— 升级动作在电脑上，那台电脑此刻可能不在手边；
                    // 把 App 锁死只会让用户连「远程重启电脑」这个自救入口都用不了。
                    Button(onClick = onDismiss, modifier = Modifier.weight(1f)) {
                        Text(if (hasUpdate || gatewayRequired) "取消" else "知道了", fontSize = 14.sp)
                    }
                }
            }
        }
    }
}

/** 电脑端网关栏：版本对照 + 必要性 + 升级入口。 */
@Composable
private fun GatewaySection(
    gateway: GatewayUpdate.Snapshot,
    busy: Boolean,
    message: String,
    onUpgrade: () -> Unit,
    onSteps: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("电脑端网关", fontSize = 15.sp, fontWeight = FontWeight.Medium)
            Text(
                if (gateway.belowMinimum) "强制更新" else "有新版本",
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = MiuixTheme.colorScheme.primary,
            )
        }
        Text(
            buildString {
                append("本地 ${gateway.version ?: "版本未知"}")
                if (gateway.belowMinimum) append("  ·  要求 ≥ ${GatewayUpdate.MIN_VERSION}")
                else gateway.latest?.let { append("  ·  最新 $it") }
            },
            fontSize = 12.sp,
            color = MiuixTheme.colorScheme.onBackgroundVariant,
        )
        if (gateway.belowMinimum) {
            Text(
                "旧版缺少远程重启与断线自愈，且无法接收后续更新。",
                fontSize = 13.sp,
                lineHeight = 19.sp,
            )
            Text(
                "不升级将导致：连接反复中断、远程重启不可用、性能页无数据。",
                fontSize = 13.sp,
                lineHeight = 19.sp,
                color = MiuixTheme.colorScheme.onBackgroundVariant,
            )
        }
        if (message.isNotBlank()) {
            Text(message, fontSize = 12.sp, color = MiuixTheme.colorScheme.primary)
        }
        Spacer(Modifier.height(2.dp))
        Button(
            onClick = if (gateway.remoteUpgrade) onUpgrade else onSteps,
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColorsPrimary(),
        ) {
            Text(
                when {
                    busy -> "正在升级…"
                    gateway.remoteUpgrade -> "升级网关"
                    else -> "查看升级步骤"
                },
                fontSize = 14.sp,
            )
        }
    }
}

/** 手机 App 栏：版本对照 + 更新内容 + 两条下载通道。 */
@Composable
private fun AppSection(
    version: String,
    notes: String,
    hasUpdate: Boolean,
    canGithub: Boolean,
    canLanzou: Boolean,
    onGithub: () -> Unit,
    onLanzou: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("手机 App", fontSize = 15.sp, fontWeight = FontWeight.Medium)
            Text(
                if (hasUpdate) "可选更新" else "当前版本",
                fontSize = 12.sp,
                color = MiuixTheme.colorScheme.onBackgroundVariant,
            )
        }
        if (hasUpdate) {
            Text(
                "当前 ${com.dsh.mobile.BuildConfig.VERSION_NAME}  ·  最新 $version",
                fontSize = 12.sp,
                color = MiuixTheme.colorScheme.onBackgroundVariant,
            )
        }
        Text(notes, fontSize = 13.sp, lineHeight = 20.sp, color = MiuixTheme.colorScheme.onBackgroundVariant)
        if (hasUpdate) {
            Spacer(Modifier.height(2.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(
                    onClick = onGithub,
                    enabled = canGithub,
                    modifier = Modifier.weight(1f),
                    colors = ButtonDefaults.buttonColorsPrimary(),
                ) { Text("GitHub 下载", fontSize = 14.sp) }
                Button(
                    onClick = onLanzou,
                    enabled = canLanzou,
                    modifier = Modifier.weight(1f),
                    colors = ButtonDefaults.buttonColorsPrimary(),
                ) { Text("蓝奏云下载", fontSize = 14.sp) }
            }
        }
    }
}
