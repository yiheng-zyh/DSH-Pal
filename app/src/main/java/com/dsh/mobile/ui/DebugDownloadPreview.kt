package com.dsh.mobile.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.dsh.mobile.update.DownloadStage
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 仅 DEBUG 构建的下载弹窗预览（`am start ... --ez debug_download_preview true` 进入）。
 *
 * 为什么要它：下载弹窗要真正跑起来需要"比已装版本更高"的元数据与包体，而版本号在发版前
 * 是冻结的 —— 没有这个开关，弹窗的实际排版与阶段切换在真机上根本无法核对。
 * Release 构建里这条路径不可达（外层用 BuildConfig.DEBUG 拦住），不会影响用户。
 */
@Composable
fun DebugDownloadPreviewScreen(onBack: () -> Unit) {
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

    Column(Modifier.fillMaxSize().padding(20.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("下载弹窗预览（仅调试包）", fontSize = 18.sp)
        Text("总大小按 84,911,859 字节（实测包体）计算。", fontSize = 12.sp, color = MiuixTheme.colorScheme.onBackgroundVariant)
        // 更新提示弹窗的强制态：不用去改网关版本号就能核对"强制更新"这套文案。
        Button(
            onClick = { showPrompt = true },
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColorsPrimary(),
        ) { Text("更新提示弹窗（网关强制更新）", fontSize = 14.sp) }
        cases.forEachIndexed { index, case ->
            Button(
                onClick = { opened = index },
                modifier = Modifier.fillMaxWidth(),
                colors = if (index == 0) ButtonDefaults.buttonColorsPrimary() else ButtonDefaults.buttonColors(),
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
