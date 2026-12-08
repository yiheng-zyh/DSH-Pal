package com.dsh.mobile.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.dsh.mobile.BuildConfig
import com.dsh.mobile.core.AppAnnouncement
import com.dsh.mobile.core.AppLinks
import com.dsh.mobile.core.GatewayUpdate
import com.dsh.mobile.core.NetworkConnectivity
import com.dsh.mobile.core.RemoteRestart
import com.dsh.mobile.core.SettingsStore
import com.dsh.mobile.update.AppUpdates
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 启动时的更新提示。
 *
 * 行为（2026-12-08 起分两栏）：
 *  - 进入 App 就**主动检查一次**（不受「自动检查」开关限制，那条只影响后台轮询），
 *    同时问一次电脑端网关版本（`/api/pair/status` 的 `control.update`）。
 *  - 有新版本 → 弹更新窗口，正文分「电脑端网关」与「手机 App」两栏，各自给出
 *    当前版本、目标版本与操作入口。
 *  - 无新版本 → 弹本版本的更新说明（同一份公告），按钮为「提 Issue / 知道了」。
 *  - **网关低于最低要求时是软强制**：每次冷启动都会弹，不写「已看过」标记，
 *    也不受「启动弹窗」开关约束；但点「稍后」只关当次，不阻断进入工作台。
 *    不阻断的理由：升级动作发生在电脑上，那台电脑此刻可能不在手边，把 App 锁死
 *    只会连「远程重启电脑」这个自救入口一起失去。
 *  - App 自身的新版本仍然只弹一次（按 versionCode 记忆），避免每次冷启动都打扰。
 */
@Composable fun UpdateNoticeHost(readyForNotice:Boolean){
    val context=LocalContext.current
    val updates=remember{AppUpdates.get(context)}
    val state by updates.state.collectAsState()
    val visible by NetworkConnectivity.visible.collectAsState()
    val network by NetworkConnectivity.state.collectAsState()
    var settled by remember{mutableStateOf(false)}
    var presented by remember{mutableStateOf(false)}
    var dismissedThisSession by remember{mutableStateOf(false)}
    var openUpdates by remember{mutableStateOf(false)}

    // 网关版本：异步读一次（断网/未配对时 known=false，不据此催用户升级）。
    var gateway by remember{mutableStateOf<GatewayUpdate.Snapshot?>(null)}
    var gatewayBusy by remember{mutableStateOf(false)}
    var gatewayMessage by remember{mutableStateOf("")}
    val scope=rememberCoroutineScope()

    // 更新说明：优先远程（改文案不必重新打包），拉不到回退 APK 内置。
    val bundledNotes=remember{runCatching{context.assets.open("app-release-notes.txt").bufferedReader().use{it.readText()}}.getOrDefault("")}
    val notes=state.releaseNotes?.takeIf{it.isNotBlank()} ?: bundledNotes

    // 启动即检查一次；网络可用后再补一次（防止冷启动时还没网）。
    LaunchedEffect(Unit){updates.check(manual=true)}
    LaunchedEffect(visible,network.available){
        if(visible&&network.available&&state.checkedAt==0L)updates.check(manual=true)
    }
    LaunchedEffect(readyForNotice,visible){
        settled=false
        if(readyForNotice&&visible){delay(1200);settled=true}
    }

    /** 电脑端地址与配对凭据。Cookie 只能在主线程取，所以这个 lambda 只在主线程调用。 */
    fun currentTarget():Pair<String,String>{
        val base=runCatching{SettingsStore(context).currentBaseUrl}.getOrDefault("").ifBlank{""}
        if(base.isBlank())return "" to ""
        return base to runCatching{RemoteRestart.readCookie(base)}.getOrDefault("")
    }

    LaunchedEffect(settled){
        if(!settled)return@LaunchedEffect
        val (base,cookie)=currentTarget()
        if(base.isBlank()){gateway=null;return@LaunchedEffect}
        gateway=GatewayUpdate.read(base,cookie)
    }

    // state.release 由 AppRelease.latest() 产出，本身已是「比当前版本新」的结果；
    // 为空即表示没有更新，此时弹窗展示本版本的更新说明。
    val release=state.release
    val promptKey="prompt-${BuildConfig.VERSION_CODE}-${release?.version ?: "installed"}"
    val gatewayRequired=gateway?.belowMinimum==true

    LaunchedEffect(settled,release,state.popups,gateway){
        if(!settled||presented)return@LaunchedEffect
        // 网关过低时无视「启动弹窗」开关与「已看过」记忆：这正是"强制"的语义。
        if(!gatewayRequired&&!state.popups)return@LaunchedEffect
        if(!gatewayRequired&&updates.seen(promptKey))return@LaunchedEffect
        presented=true
    }

    val showPrompt=settled&&presented&&!state.downloading&&!dismissedThisSession

    if(showPrompt){
        // 无新版时这个弹窗仍要展示「本版更新说明」，此时不能再写「发现新版本」，
        // 也不该显示下载按钮（没有可下的东西）。
        val available=release
        UpdatePromptDialog(
            show=true,
            version=available?.version ?: BuildConfig.VERSION_NAME,
            notes=available?.notes?.ifBlank{notes} ?: notes,
            hasUpdate=available!=null,
            canGithub=available?.downloadable==true,
            canLanzou=available?.hasLanzou==true,
            message=if(state.downloading) state.downloadMessage else "",
            gateway=gateway,
            gatewayBusy=gatewayBusy,
            gatewayMessage=gatewayMessage,
            onGatewayUpgrade={
                if(gatewayBusy)return@UpdatePromptDialog
                val (base,cookie)=currentTarget()
                if(base.isBlank()){gatewayMessage="未配置电脑端地址";return@UpdatePromptDialog}
                gatewayBusy=true
                gatewayMessage=""
                scope.launch{
                    val result=GatewayUpdate.apply(base,cookie)
                    gatewayMessage=if(result.ok&&result.needsRestart){
                        "${result.message}，约 10 秒后恢复连接"
                    } else result.message
                    gatewayBusy=false
                    if(result.ok){
                        // 给网关几秒完成重启，再把真实版本读回来；读不到就保留提示。
                        delay(6000)
                        gateway=GatewayUpdate.read(base,cookie)
                    }
                }
            },
            onGatewaySteps={
                val remote=gateway?.remoteUpgrade==true
                gatewayMessage=if(remote){
                    "电脑端未接受远程升级，请在该电脑上双击 update-gateway.cmd 后重试。"
                } else {
                    "在电脑上操作：① 打开 Pal 工具目录 ② 双击 update-gateway.cmd ③ 完成后回到本页重试。该版本网关无法由手机代升级。"
                }
            },
            onGithub={updates.markSeen(promptKey);updates.download(AppUpdates.Channel.Github);openUpdates=true},
            onLanzou={updates.markSeen(promptKey);updates.download(AppUpdates.Channel.Lanzou);openUpdates=true},
            onIssue={
                updates.markSeen(promptKey)
                runCatching{context.startActivity(Intent(Intent.ACTION_VIEW,Uri.parse("${AppLinks.PROJECT}/issues/new")))}
            },
            onDismiss={
                dismissedThisSession=true
                // 软强制：网关必须升级时**不写**「已看过」，下次冷启动仍会提示。
                if(!gatewayRequired)updates.markSeen(promptKey)
            },
        )
    }

    if(openUpdates)Dialog(onDismissRequest={openUpdates=false},properties=DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)){
        com.dsh.mobile.ui.screen.UpdatesScreen{openUpdates=false}
    }
}
