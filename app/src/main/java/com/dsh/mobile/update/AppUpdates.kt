package com.dsh.mobile.update

import android.content.Context
import android.webkit.CookieManager
import com.dsh.mobile.BuildConfig
import com.dsh.mobile.core.*
import java.io.File
import java.io.IOException
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import okhttp3.*

/**
 * 下载阶段。独立于"有没有在下载"的布尔值：用户要看的不只是"在动"，
 * 而是"现在卡在解析地址、连接服务器、还是已经在传字节、还是在校验"。
 * 取消与失败也归到阶段里说清楚。
 */
enum class DownloadStage { Idle, Resolving, Connecting, Downloading, Verifying, Ready, Failed }

data class UpdateState(val checking:Boolean=false,val checkedAt:Long=0,val message:String="尚未检查更新",val release:AppRelease?=null,
                       val announcements:List<AppAnnouncement> = emptyList(),val announcementMessage:String="",val downloading:Boolean=false,
                       val downloaded:Long=0,val stage:DownloadStage=DownloadStage.Idle,val failedAt:DownloadStage?=null,val readyFile:File?=null,val downloadMessage:String="",val automatic:Boolean=true,val previews:Boolean=true,val popups:Boolean=true,val readRevision:Int=0,
                       /** 远程更新说明；null 表示未配置或拉取失败，调用方回退到 APK 内置文本。 */
                       val releaseNotes:String?=null)

/** App-owned update state; no DSH Cookie, pairing credential or VPN setting is involved. */
class AppUpdates private constructor(context:Context) {
    private val app=context.applicationContext
    private val preferences=app.getSharedPreferences("app_updates",Context.MODE_PRIVATE)
    private val scope=CoroutineScope(SupervisorJob()+Dispatchers.IO)
    private val mutable=MutableStateFlow(UpdateState(automatic=preferences.getBoolean("automatic",true),previews=preferences.getBoolean("previews",BuildConfig.VERSION_NAME.contains('-')),popups=preferences.getBoolean("popups",true)))
    val state=mutable.asStateFlow()
    private val checking=AtomicBoolean(false)
    private var downloading:Job?=null
    @Volatile private var downloadCall:Call?=null
    private val cancelled=AtomicBoolean(false)
    private val client=OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .connectTimeout(12,TimeUnit.SECONDS).readTimeout(25,TimeUnit.SECONDS).callTimeout(5,TimeUnit.MINUTES).build()

    init{
        runCatching { preferences.getString("announcement_cache",null)?.let { json->
            mutable.update{it.copy(
                announcements=AppAnnouncement.parse(json,BuildConfig.VERSION_CODE.toLong()),
                releaseNotes=AppAnnouncement.parseReleaseNotes(json,BuildConfig.VERSION_NAME),
            )}
        }}
    }
    fun configure(automatic:Boolean=state.value.automatic,previews:Boolean=state.value.previews,popups:Boolean=state.value.popups){
        preferences.edit().putBoolean("automatic",automatic).putBoolean("previews",previews).putBoolean("popups",popups).apply()
        mutable.update{it.copy(automatic=automatic,previews=previews,popups=popups)}
    }
    fun check(manual:Boolean=true){
        val now=System.currentTimeMillis()
        if(!manual&&(!state.value.automatic||now-preferences.getLong("last_attempt",0)<86_400_000))return
        if(state.value.downloading||!checking.compareAndSet(false,true))return
        preferences.edit().putLong("last_attempt",now).apply()
        mutable.update{it.copy(checking=true,message="正在检查版本与公告…")}
        scope.launch{
            try{
                var release=state.value.release;var releaseMessage=""
                /**
                 * 元数据源顺序（2026-12-08 调整）：
                 *   ① 蓝奏云 latest.json —— 国内实测可达，且与包体同一个地方（自举）
                 *   ② GitHub Releases API —— 判断"有没有新版"最权威，但国内时通时不通
                 *   ③ github.io download.json —— 兜底（电脑侧实测该域名会超时，所以排最后）
                 *
                 * 顺序换过的原因很具体：原来 ① 其实是 github.io，② 才是 API ——
                 * 两条都在 GitHub 系，蓝奏云里那 80 MB 的包就永远没人点得到。
                 */
                /**
                 * 元数据源（2026-12-09 重新排序）：**国内镜像优先**。
                 *
                 * 顺序的来历：GitHub 直连在国内不可靠（实测有网络把 `api.github.com`
                 * 解析到 `127.0.0.1`、`github.io` 直连超时），而蓝奏云对自动请求有反爬
                 * （CDN 回 `denied by http_custom`，最后一步会被弹回详情页）——
                 * 两条都不适合当元数据源。实测可用的是两个 raw 镜像：
                 *   gh-proxy     200 / 1.5s
                 *   jsdelivr    200 / 1.3s
                 * 它们读的是同一个仓库文件，也就意味着**元数据跟着代码一起发布**，
                 * 不需要额外的平台、账号或手工上传。
                 */
                var mirror:AppRelease?=null
                for (url in AppLinks.METADATA_MIRRORS) {
                    mirror = runCatching { AppRelease.fromDownloadJson(text(url, 256*1024), BuildConfig.VERSION_NAME) }.getOrNull()
                    if (mirror != null) { RunLog.info("Update","metadata via ${URI(url).host}"); break }
                }
                try{
                    val body=text(AppLinks.RELEASE_API,1024*1024)
                    release=AppRelease.latest(body,BuildConfig.VERSION_NAME,state.value.previews)
                    val candidate=release
                    if(candidate?.apkUrl!=null&&candidate.sha256==null&&candidate.checksumsUrl!=null){
                        val hash=runCatching{AppRelease.checksum(text(candidate.checksumsUrl,32768),URI(candidate.apkUrl).path.substringAfterLast('/'))}.getOrNull()
                        release=candidate.copy(sha256=hash)
                    }
                    releaseMessage=if(release==null)"未发现比当前版本更新的已发布版本"else "发现新版本 ${release.version}"
                }catch(e:Exception){
                    releaseMessage=if(e is RateLimited)"检查过于频繁，请稍后重试或打开发布页"else "暂时无法检查更新，请检查网络后重试"
                }

                // 国内源（蓝奏云/下载页）与 GitHub 任一可用即提示新版本；同版本时把蓝奏云入口并入，
                // 让用户不必先翻到 GitHub 才知道包在哪。**同版本不算"发现新版本"**——否则每次检查
                // 都会在"已是最新"时误报一条更新。
                val gh=release
                val installed=ReleaseVersion.parse(BuildConfig.VERSION_NAME)
                val mirrorNewer=mirror?.let{m->runCatching{installed!=null&&ReleaseVersion.parse(m.version)!!>installed}.getOrDefault(false)}?:false
                release=when{
                    gh!=null&&mirror!=null&&mirror.version==gh.version->gh.copy(lanzouUrl=mirror.lanzouUrl,lanzouPassword=mirror.lanzouPassword,apkName=mirror.apkName)
                    gh!=null->gh
                    mirrorNewer->{releaseMessage="发现新版本 ${mirror.version}（国内下载）";mirror}
                    else->null
                }
                var news:List<AppAnnouncement>?=null;var newsMessage="";var remoteNotes:String?=null
                try{
                    val json=text(AppLinks.ANNOUNCEMENTS,128*1024)
                    news=AppAnnouncement.parse(json,BuildConfig.VERSION_CODE.toLong())
                    remoteNotes=AppAnnouncement.parseReleaseNotes(json,BuildConfig.VERSION_NAME)
                    preferences.edit().putString("announcement_cache",json).apply()
                }catch(e:Exception){newsMessage=if(e is MissingFeed)"公告源尚未发布，保留已缓存公告"else "公告暂时不可用，保留已缓存公告"}
                mutable.update { old->old.copy(checking=false,checkedAt=now,release=release,readyFile=old.readyFile?.takeIf{old.release?.id==release?.id&&old.release?.sha256==release?.sha256},
                    message=releaseMessage,
                    announcements=news?:old.announcements,announcementMessage=newsMessage,
                    releaseNotes=remoteNotes ?: old.releaseNotes) }
            }catch(e:Exception){
                mutable.update{it.copy(checking=false,message=if(e is RateLimited)"检查过于频繁，请稍后重试或打开发布页"else "暂时无法检查更新，请检查网络后重试")}
            }finally{checking.set(false)}
        }
    }
    private class MissingFeed:IOException()
    private class RateLimited:IOException()
    private fun allowedRequest(raw:String):Boolean=allows(raw)
    private fun open(raw:String,isDownload:Boolean=false):Response {
        var url=raw
        repeat(6){
            kotlin.check(allowedRequest(url)){"更新地址不受支持"}
            val request=Request.Builder().url(url).header("User-Agent","DSH-Pal/${BuildConfig.VERSION_NAME}").header("Accept",if(url==AppLinks.RELEASE_API)"application/vnd.github+json"else "*/*").build()
            val call=client.newCall(request);if(isDownload){downloadCall=call;if(cancelled.get())call.cancel()}
            val response=call.execute()
            if(response.code in setOf(301,302,303,307,308)){
                val location=response.header("Location");val next=location?.let{response.request.url.resolve(it)?.toString()};response.close()
                url=next?:throw IOException("更新地址跳转无效")
            }else return response
        }
        throw IOException("更新地址跳转次数过多")
    }
    private fun text(url:String,limit:Int):String=open(url).use{response->
        if(response.code==404)throw MissingFeed()
        if(response.code in setOf(403,429))throw RateLimited()
        kotlin.check(response.isSuccessful){"更新信息暂不可用"}
        val body=response.body?:throw IOException("更新信息为空")
        kotlin.check(body.contentLength()<=limit){"更新信息过大"}
        body.byteStream().use{input->
            val out=java.io.ByteArrayOutputStream();val buffer=ByteArray(8192)
            while(true){val n=input.read(buffer);if(n<0)break;kotlin.check(out.size()+n<=limit){"更新信息过大"};out.write(buffer,0,n)}
            out.toString("UTF-8")
        }
    }
    /** 下载通道：Auto 沿用旧的择优逻辑（蓝奏云优先，失败回退 GitHub）；其余强制走指定通道。 */
    enum class Channel { Auto, Lanzou, Github }

    fun download(channel:Channel=Channel.Auto){
        val release=state.value.release?:return
        if((!release.downloadable&&!release.hasLanzou)||downloading?.isActive==true)return
        // 指定通道不可用时直接给出明确提示，不静默改走另一条。
        if(channel==Channel.Lanzou&&!release.hasLanzou){mutable.update{it.copy(downloadMessage="本版本未提供蓝奏云下载")};return}
        if(channel==Channel.Github&&!release.downloadable){mutable.update{it.copy(downloadMessage="本版本未提供 GitHub 下载")};return}
        cancelled.set(false)
        mutable.update{it.copy(downloading=true,downloaded=0,stage=DownloadStage.Resolving,failedAt=null,readyFile=null,downloadMessage="正在准备下载…")}
        downloading=scope.launch{
            try{
                val directory=File(app.cacheDir,"app-updates")
                val saved=File(directory,"update.apk")
                val file=if(UpdateDownload.matches(saved,release.apkSize,release.sha256!!))saved else{
                    // Auto：蓝奏云优先（国内快），失败回退 GitHub；指定通道时不回退。
                    var received=false
                    if(release.hasLanzou&&channel!=Channel.Github){
                        mutable.update{it.copy(downloadMessage="正在从蓝奏云解析下载地址…")}
                        val resolved=runCatching{LanzouResolver.resolve(app,release.lanzouUrl!!,release.lanzouPassword.orEmpty(),release.apkName?:"DSH-Pal-${release.version}.apk")}.getOrNull()
                        if(resolved!=null){
                            mutable.update{it.copy(stage=DownloadStage.Connecting,downloadMessage="正在连接服务器…")}
                            runCatching{
                                openDirect(resolved.first,resolved.second).use{response->
                                    kotlin.check(response.code==200){"蓝奏云下载暂不可用"}
                                    val body=response.body?:throw IOException("下载内容为空")
                                    var last=0L
                                    body.byteStream().use{input->UpdateDownload.receive(input,directory,release.apkSize,release.sha256,{cancelled.get()||!isActive}){bytes->
                                        val now=System.currentTimeMillis();if(now-last>=250||bytes==release.apkSize){last=now;mutable.update{it.copy(downloaded=bytes,stage=DownloadStage.Downloading)}}
                                    }}
                                }
                                received=true
                            }.onFailure{
                                if(channel==Channel.Lanzou)throw IOException("蓝奏云下载失败，请稍后重试或改用 GitHub")
                                mutable.update{it.copy(downloadMessage="蓝奏云下载中断，切换 GitHub 重试…")}
                            }
                        }else if(channel==Channel.Lanzou)throw IOException("蓝奏云地址解析失败，请稍后重试或改用 GitHub")
                    }
                    if(!received){
                        kotlin.check(release.apkUrl!=null){"暂无可用下载源，请稍后重试或从发布页下载"}
                        var lastFailure=""
                        /**
                         * 逐个候选试：`gh-proxy` → `ghproxy.net` → GitHub 原始地址。
                         * 2026-12-09 实测同一资产：gh-proxy 1.16 MB/s（CF 已缓存），
                         * ghproxy.net 12 KB/s（基本不可用），直连多数网络不通。
                         * 每个候选都要么完整下完并通过 sha256，要么整条丢弃 —— 不留半成品。
                         */
                        for(candidate in AppLinks.apkCandidates(release.apkUrl)){
                            if(cancelled.get()||!isActive)throw CancellationException()
                            mutable.update{it.copy(stage=DownloadStage.Connecting,downloadMessage="正在连接服务器…")}
                            val attempt=runCatching{
                                open(candidate,true).use{response->
                                    kotlin.check(response.code==200){"HTTP ${response.code}"}
                                    val body=response.body?:throw IOException("下载内容为空")
                                    kotlin.check(body.contentLength()==-1L||body.contentLength()==release.apkSize){"安装包大小与发布记录不一致"}
                                    var last=0L
                                    body.byteStream().use{input->UpdateDownload.receive(input,directory,release.apkSize,release.sha256,{cancelled.get()||!isActive}){bytes->
                                        val now=System.currentTimeMillis();if(now-last>=250||bytes==release.apkSize){last=now;mutable.update{it.copy(downloaded=bytes,stage=DownloadStage.Downloading)}}
                                    }}
                                }
                            }
                            if(attempt.isSuccess){received=true;break}
                            lastFailure=attempt.exceptionOrNull()?.message?.take(120).orEmpty().ifBlank{"未知错误"}
                            RunLog.warn("Update","apk source failed: ${candidate.take(70)} -> $lastFailure")
                            mutable.update{it.copy(downloadMessage="当前通道不可用，换下一个…")}
                        }
                        if(!received)throw IOException("下载通道都不可用：$lastFailure")
                    }
                    saved
                }
                if(cancelled.get()||!isActive)throw CancellationException()
                mutable.update{it.copy(stage=DownloadStage.Verifying,downloadMessage="正在校验安装包…")}
                UpdateInstaller.verify(app,file,release)
                mutable.update{it.copy(downloading=false,downloaded=release.apkSize,stage=DownloadStage.Ready,readyFile=file,downloadMessage="下载完成，校验通过，可以安装")}
            }catch(e:Exception){
                val cancelledNow=cancelled.get()||e is CancellationException||e is java.util.concurrent.CancellationException
                // 记下**失败发生在哪一步**：界面据此只给那一步打叉。
                // 早先按"已下载字节>0"去猜，下载失败会把校验也标成失败，看着像校验没过。
                val failedAt=state.value.stage
                val message=if(cancelledNow)"下载已取消，可重新下载"else when(e){
                    is IllegalStateException,is IllegalArgumentException->e.message?.take(160)?:"安装包校验失败"
                    else->"下载中断，请检查网络后重试"
                }
                mutable.update{it.copy(downloading=false,stage=if(cancelledNow)DownloadStage.Idle else DownloadStage.Failed,failedAt=if(cancelledNow)null else failedAt,readyFile=null,downloadMessage=message)}
            }finally{downloadCall=null}
        }
    }
    /** 蓝奏云直链下载：带解析出的 Cookie，跟随 CDN 跳转，不做 GitHub 白名单校验。 */
    private fun openDirect(url:String,cookie:String):Response {
        val builder=Request.Builder().url(url).header("User-Agent","Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36")
        // 蓝奏云 CDN 的防盗链会看 Referer：缺失时 edge 直接回 `denied by http_custom`。
        builder.header("Referer","https://wwbvv.lanzoul.com/")
        if(cookie.isNotBlank())builder.header("Cookie",cookie)
        val call=client.newCall(builder.build());downloadCall=call;if(cancelled.get())call.cancel()
        return call.execute()
    }
    fun cancelDownload(){cancelled.set(true);downloadCall?.cancel()}
    fun invalidateDownloaded(message:String){mutable.update{it.copy(readyFile=null,downloadMessage=message)}}
    fun seen(id:String)=preferences.getStringSet("seen",emptySet()).orEmpty().contains(id)
    fun markSeen(id:String){val values=preferences.getStringSet("seen",emptySet()).orEmpty().toMutableSet();values+=id;preferences.edit().putStringSet("seen",values.toList().takeLast(100).toSet()).apply();mutable.update{it.copy(readRevision=it.readRevision+1)}}
    companion object {
        @Volatile private var instance:AppUpdates?=null
        fun get(context:Context):AppUpdates=instance?:synchronized(this){instance?:AppUpdates(context).also{instance=it}}
        /**
         * 允许请求的地址白名单。`open()` 和单测都走这一份，避免两处分叉。
         *
         * 必须包含 DOWNLOAD_JSON（国内下载页）：它是蓝奏云下载通道的唯一数据源。
         * 0.1.2 起就有「蓝奏云优先」逻辑，但这里一直漏登记，导致
         * `text(AppLinks.DOWNLOAD_JSON)` 每次都被 `kotlin.check` 拒掉，
         * 再被外层 `runCatching{}.getOrNull()` 吞成 null —— mirror 永远拿不到，
         * 弹窗只剩 GitHub 的 AppRelease（无 lanzouUrl），蓝奏云按钮就一直置灰。
         */
        internal fun allows(raw:String):Boolean=runCatching{
            val u=URI(raw);u.scheme=="https"&&u.userInfo==null&&u.port==-1&&u.rawFragment==null&&(
                // 元数据镜像按**完整 URL**逐条放行，而不是放行整个域名 —— 这三条是只读资源，
                // 没必要把 gh-proxy/jsdelivr 的任意路径都开给更新模块。
                raw in AppLinks.METADATA_MIRRORS||AppLinks.isMirroredAsset(raw)||
                raw==AppLinks.RELEASE_API||raw==AppLinks.ANNOUNCEMENTS||raw==AppLinks.DOWNLOAD_JSON||AppLinks.releaseUrl(raw)||
                    u.host in setOf("release-assets.githubusercontent.com","objects.githubusercontent.com","github-releases.githubusercontent.com")
            )
        }.getOrDefault(false)
    }
}
