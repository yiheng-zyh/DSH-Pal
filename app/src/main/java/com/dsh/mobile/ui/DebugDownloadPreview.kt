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
    val cases = listOf(
        Triple("解析下载地址（Resolving）", DownloadStage.Resolving, 0L to "正在从蓝奏云解析下载地址…"),
        Triple("下载中 39%（Downloading）", DownloadStage.Downloading, 33_000_000L to "正在下载安装包…"),
        Triple("校验中（Verifying）", DownloadStage.Verifying, 84_911_859L to "正在校验安装包…"),
        Triple("已就绪（Ready）", DownloadStage.Ready, 84_911_859L to "下载完成，校验通过，可以安装"),
        Triple("失败（Failed）", DownloadStage.Failed, 12_000_000L to "下载中断，请检查网络后重试"),
        Triple("已取消（Idle）", DownloadStage.Idle, 0L to "下载已取消，可重新下载"),
    )
    var opened by remember { mutableStateOf<Int?>(null) }

    Column(Modifier.fillMaxSize().padding(20.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("下载弹窗预览（仅调试包）", fontSize = 18.sp)
        Text("点任一项查看对应阶段；总大小按 84,911,859 字节（实测包体）计算。", fontSize = 12.sp, color = MiuixTheme.colorScheme.onBackgroundVariant)
        cases.forEachIndexed { index, case ->
            Button(
                onClick = { opened = index },
                modifier = Modifier.fillMaxWidth(),
                colors = if (index == 0) ButtonDefaults.buttonColorsPrimary() else ButtonDefaults.buttonColors(),
            ) { Text(case.first, fontSize = 14.sp) }
        }
        Button(onClick = onBack, modifier = Modifier.fillMaxWidth()) { Text("退出", fontSize = 14.sp) }
    }

    opened?.let { index ->
        val (_, stage, payload) = cases[index]
        UpdateDownloadDialog(
            show = true,
            stage = stage,
            fromVersion = "0.1.6",
            toVersion = "0.1.7",
            downloaded = payload.first,
            total = 84_911_859L,
            message = payload.second,
            onCancel = { opened = null },
            onInstall = { opened = null },
            onRetry = { opened = null },
            onDismiss = { opened = null },
        )
    }
}
