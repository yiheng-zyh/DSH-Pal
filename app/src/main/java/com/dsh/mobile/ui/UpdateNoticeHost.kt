package com.dsh.mobile.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.dsh.mobile.BuildConfig
import com.dsh.mobile.core.AppLinks
import com.dsh.mobile.core.GatewayUpdate
import com.dsh.mobile.core.NetworkConnectivity
import com.dsh.mobile.core.RemoteRestart
import com.dsh.mobile.core.SettingsStore
import com.dsh.mobile.update.AppUpdates
import com.dsh.mobile.update.UpdateInstaller
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 启动时的更新提示。
 *
 * 行为（2026-12-08 起）：
 *  - 进入 App 就主动检查一次（不受「自动检查」开关限制，那条只影响后台轮询），
 *    同时问一次电脑端网关版本（`/api/pair/status` 的 `control.update`）。
 *  - 有新版 → 弹更新窗口，正文分「电脑端网关」与「手机 App」两栏。
 *  - **点下载不再跳全屏页**：原地弹出下载弹窗，展示解析/下载/校验的阶段日志、进度条与百分比，
 *    失败就地说清原因。跳页那版的问题是用户刚做完决定就被弹走，看不到"在动还是卡住"。
 *  - 网关低于最低要求时是软强制：每次冷启动都会弹，不写「已看过」标记，也不受「启动弹窗」
 *    开关约束；但点「取消」只关当次，不阻断进入工作台（升级动作在电脑上，那台电脑此刻
 *    可能不在手边，把 App 锁死只会连「远程重启电脑」这个自救入口一起失去）。
 *  - App 自身的新版本仍然只弹一次（按 versionCode 记忆）。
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
    val scope=rememberCoroutineScope()

    // 网关版本：异步读一次（断网/未配对时 known=false，不据此催用户升级）。
    var gateway by remember{mutableStateOf<GatewayUpdate.Snapshot?>(null)}
    var gatewayBusy by remember{mutableStateOf(false)}
    var gatewayMessage by remember{mutableStateOf("")}

    // 下载弹窗：记住用户点的通道，重试时沿用同一个，不擅自换源。
    var showDownload by remember{mutableStateOf(false)}
    var lastChannel by remember{mutableStateOf(AppUpdates.Channel.Auto)}
    var installing by remember{mutableStateOf(false)}
    var installError by remember{mutableStateOf("")}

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

    // state.release 由 AppRelease 产出，本身已是「比当前版本新」的结果；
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

    // 下载弹窗打开后，由 stage 驱动显示；下载器自己会切 Ready/Failed，不需要这里再判断。
    val showPrompt=settled&&presented&&!state.downloading&&!dismissedThisSession&&!showDownload

    if(showPrompt){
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
            onGithub={
                updates.markSeen(promptKey);lastChannel=AppUpdates.Channel.Github
                installError="";showDownload=true;updates.download(lastChannel)
            },
            onLanzou={
                // 蓝奏云有 CDN 反爬（`denied by http_custom`，末跳会被弹回详情页），
                // 应用内自动下载走不通 → 直接交给浏览器手动下载，而不是让用户等一次注定失败的进度条。
                updates.markSeen(promptKey)
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(AppLinks.LANZOU_FOLDER))) }
                showDownload = false
            },
            onIssue={
                updates.markSeen(promptKey)
                runCatching{context.startActivity(Intent(Intent.ACTION_VIEW,Uri.parse("${AppLinks.PROJECT}/issues/new")))}
            },
            onDismiss={
                dismissedThisSession=true
                // 软强制：网关必须升级时不写「已看过」，下次冷启动仍会提示。
                if(!gatewayRequired)updates.markSeen(promptKey)
            },
        )
    }

    if(showDownload){
        // 阶段日志里的"校验/就绪"由 stage 推导；这里只额外叠加安装时的本地错误。
        UpdateDownloadDialog(
            show=true,
            stage=state.stage,
            fromVersion=BuildConfig.VERSION_NAME,
            toVersion=state.release?.version ?: BuildConfig.VERSION_NAME,
            downloaded=state.downloaded,
            total=state.release?.apkSize ?: 0L,
            message=installError.ifBlank{state.downloadMessage},
            failedAt=state.failedAt,
            onCancel={updates.cancelDownload()},
            onInstall={
                if(installing)return@UpdateDownloadDialog
                val file=state.readyFile
                val target=state.release
                if(file==null||target==null){installError="安装包尚未就绪，请重新下载";return@UpdateDownloadDialog}
                installing=true
                installError=""
                scope.launch{
                    try{
                        withContext(Dispatchers.IO){UpdateInstaller.verify(context,file,target)}
                        val problem=UpdateInstaller.install(context,file)
                        if(!problem.isNullOrBlank())installError=problem
                    }catch(e:Exception){
                        installError=e.message?.take(160)?:"无法打开系统安装，请重试"
                    }finally{installing=false}
                }
            },
            onRetry={installError="";updates.download(lastChannel)},
            onDismiss={if(!state.downloading){showDownload=false}},
        )
    }
}
