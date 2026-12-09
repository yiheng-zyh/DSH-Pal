package com.dsh.mobile.core

import java.net.URI
import org.json.JSONArray
import org.json.JSONObject

object AppLinks {
    const val PROJECT="https://github.com/yiheng-zyh/DSH-Pal"
    const val RELEASES="$PROJECT/releases"
    const val RELEASE_API="https://api.github.com/repos/yiheng-zyh/DSH-Pal/releases?per_page=20"
    const val ANNOUNCEMENTS="https://raw.githubusercontent.com/yiheng-zyh/DSH-Pal/main/updates/announcements.json"
    const val DOWNLOAD_JSON="https://yiheng-zyh.github.io/DSH-Pal/download/download.json"

    /**
     * 元数据镜像：按**国内可达性**排序，读的是同一个仓库文件。
     *
     * 为什么需要镜像：GitHub 系在国内时通时不通（实测有网络把 `api.github.com`
     * 解析到 `127.0.0.1`、`github.io` 超时），而"有没有新版"必须拿到版本号与精确字节数。
     * 实测（2026-12-09）：`gh-proxy` 200 / 1.5s，`jsdelivr` 200 / 1.3s。
     * 好处是元数据跟着代码一起发布 —— 不需要额外平台、账号或手工上传。
     */
    val METADATA_MIRRORS: List<String> = listOf(
        "https://gh-proxy.com/https://raw.githubusercontent.com/yiheng-zyh/DSH-Pal/main/download/download.json",
        "https://cdn.jsdelivr.net/gh/yiheng-zyh/DSH-Pal@main/download/download.json",
        "https://raw.githubusercontent.com/yiheng-zyh/DSH-Pal/main/download/download.json",
        DOWNLOAD_JSON,
    )

    /**
     * Release 资产（APK）的国内镜像前缀，按**实测速度**排序。
     *
     * 2026-12-09 实测（同一资产、Range 8 MB）：
     *   gh-proxy.com   206 / **1.16 MB/s** / Cloudflare 已缓存（CF-Cache-Status: HIT）
     *   ghproxy.net    206 / 12 KB/s（不可用）
     *   GitHub 直连    国内多数网络不可达
     * 所以只有 gh-proxy 是真正能用的；保留 ghproxy.net 作极慢时的兜底。
     *
     * 校验不依赖镜像：下载后仍按元数据里的 sha256 逐字节核对，镜像被替换/截断都会失败。
     */
    private val APK_MIRROR_PREFIXES = listOf(
        "https://gh-proxy.com/",
        "https://ghproxy.net/",
    )

    /** 把一个 GitHub Release 资产地址展开成「镜像优先、原始兜底」的候选列表。 */
    fun apkCandidates(url: String): List<String> {
        if (!url.startsWith("https://github.com/") && !url.contains("githubusercontent.com")) return listOf(url)
        return APK_MIRROR_PREFIXES.map { it + url } + url
    }

    /** 更新模块允许请求的镜像形式：只认「前缀 + 我们自己的 GitHub 地址」，不放开整域。 */
    fun isMirroredAsset(raw: String): Boolean {
        for (prefix in APK_MIRROR_PREFIXES) {
            if (!raw.startsWith(prefix)) continue
            val inner = raw.removePrefix(prefix)
            if (inner.startsWith("https://github.com/yiheng-zyh/DSH-Pal/")) return true
            if (inner.startsWith("https://github.com/deepseek-ai/")) return true
        }
        return false
    }
    const val BILIBILI="https://space.bilibili.com/1834666481"

/**
 * 蓝奏云**固定文件夹**与其中的元数据文件名。
 *
 * 为什么把元数据也放蓝奏云：GitHub API / github.io 在国内并不可靠（实测有网络把
 * api.github.com 解析到 127.0.0.1、github.io 直连超时），而"判断有没有新版"必须先拿到
 * 版本号、包名、精确字节数与 sha256。若元数据只放 GitHub，蓝奏云里那个 APK 就永远点不到。
 *
 * 为什么地址写死在 App 里：这是**自举**问题 —— "要先拿到元数据才知道元数据在哪"。
 * 所以文件夹位置必须是内置常量。这两个值不是凭据，是公开分享链接（任何人都能打开）。
 */
    const val LANZOU_FOLDER="https://wwbvv.lanzoul.com/b01i5zkceh"
    const val LANZOU_PASSWORD="i1x2"
    /**
     * 元数据文件名用 `.txt` 而**不是** `.json`：蓝奏云拒收 .json 扩展名
     * （上传时提示「未开放此格式的文件」，2026-12-09 实测）。内容仍是 JSON，
     * 解析按内容走、不看扩展名。
     */
    const val LANZOU_META="latest.txt"
    fun releaseUrl(raw:String):Boolean=runCatching {
        val u=URI(raw)
        u.scheme=="https"&&u.host=="github.com"&&u.userInfo==null&&u.port==-1&&u.rawQuery==null&&u.rawFragment==null&&
            u.rawPath.startsWith("/yiheng-zyh/DSH-Pal/releases/")&&!u.rawPath.contains("..")&&!u.rawPath.contains('%')
    }.getOrDefault(false)
}

data class ReleaseVersion(val numbers:List<Long>,val pre:List<String>,val revision:Long=0):Comparable<ReleaseVersion> {
    override fun compareTo(other:ReleaseVersion):Int {
        numbers.indices.forEach { i->val c=numbers[i].compareTo(other.numbers[i]);if(c!=0)return c }
        // 同一 x.y.z 内的「中途改动」小版本：0.1.3v2 (revision=2) > 0.1.3 (revision=0)。
        // 放在 1.0.0-rc 这类预发布之前比较，避免把补丁版判成预发布。
        val rc=revision.compareTo(other.revision);if(rc!=0)return rc
        if(pre.isEmpty()||other.pre.isEmpty())return when{pre.isEmpty()&&other.pre.isEmpty()->0;pre.isEmpty()->1;else->-1}
        for(i in 0 until minOf(pre.size,other.pre.size)){
            val a=pre[i];val b=other.pre[i];val na=a.toLongOrNull();val nb=b.toLongOrNull()
            val c=when{na!=null&&nb!=null->na.compareTo(nb);na!=null->-1;nb!=null->1;else->a.compareTo(b)}
            if(c!=0)return c
        }
        return pre.size.compareTo(other.pre.size)
    }
    companion object {
        /**
         * 接受两种写法：
         *   1. 语义化版本 `1.2.3` / `1.2.3-rc.1` / `v1.2.3`
         *   2. 「中途改动」小版本 `1.2.3v2`（作者习惯写法，等价于 1.2.3 revision=2，
         *      排序时高于 1.2.3、低于 1.2.4）
         */
        fun parse(raw:String):ReleaseVersion?=runCatching {
            require(raw.length<=128)
            val small=Regex("^v?(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})[vV]([1-9][0-9]{0,6})$").matchEntire(raw)
            if(small!=null){
                return ReleaseVersion((1..3).map{small.groupValues[it].toLong()},emptyList(),small.groupValues[4].toLong())
            }
            val m=Regex("^v?(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?$").matchEntire(raw)?:return null
            val pre=m.groupValues[4].takeIf{it.isNotBlank()}?.split('.')?:emptyList()
            require(pre.all{it.isNotEmpty()&&!(it.all(Char::isDigit)&&it.length>1&&it.startsWith('0'))&&(!it.all(Char::isDigit)||it.length<=9)})
            ReleaseVersion((1..3).map{m.groupValues[it].toLong()},pre)
        }.getOrNull()
    }
}
data class AppRelease(val id:String,val version:String,val title:String,val notes:String,val pageUrl:String,
                      val apkUrl:String?,val apkSize:Long,val sha256:String?,val checksumsUrl:String?,val publishedAt:String,
                      val lanzouUrl:String?=null,val lanzouPassword:String?=null,val apkName:String?=null) {
    val downloadable get()=apkUrl!=null&&sha256!=null
    val hasLanzou get()=!lanzouUrl.isNullOrBlank()&&sha256!=null
    companion object {
        /** 国内下载页数据（GitHub Pages 的 download.json，或蓝奏云里的 latest.json），含蓝奏云文件夹与校验值。 */
        fun fromDownloadJson(json:String,current:String):AppRelease? {
            val installed=ReleaseVersion.parse(current)?:return null
            val root=runCatching{JSONObject(json)}.getOrNull()?:return null
            val tag=root.optString("version");val v=ReleaseVersion.parse(tag)?:return null
            // 不高于当前版本 → 不提供（同版本不构成"有新版"；否则每次检查都会在"已是最新"时误报）。
            if(v<=installed)return null
            // 大小必须**精确**：下载器流式写到 size 就校验 count==size，安装前 UpdateInstaller.verify
            // 还会用同一个 size 再核一次。早先只存 sizeMb（1 位小数，80.9 → 84,829,798 字节），
            // 而真实包是 84,857,907 —— 差 28 KB，必然在最后一步报「大小与发布记录不一致」，
            // 看着像网络问题，实际永远是失败。所以只有**给了 sizeBytes** 才启用蓝奏云下载入口；
            // 仅 sizeMb 时降级为"只能看版本、走 GitHub"，不给一个注定失败的按钮。
            val sizeBytes=root.optLong("sizeBytes",0L).takeIf{it in 1..262144000L}
            val sizeMb=root.optDouble("sizeMb",0.0)
            val approximate=if(sizeBytes==null&&sizeMb>0)(sizeMb*1024*1024).toLong()else 0L
            val size=sizeBytes?:approximate
            if(size<=0)return null
            val sha=root.optString("sha256").lowercase();if(!sha.matches(Regex("[a-f0-9]{64}")))return null
            val lanzou=if(sizeBytes!=null)root.optJSONObject("lanzou")else null
            val name=root.optString("apkName").ifBlank{"DSH-Pal-$tag.apk"}
            return AppRelease("mirror-$tag",tag,"DSH Pal $tag","",root.optString("github").ifBlank{AppLinks.RELEASES},
                null,size,sha,null,root.optString("updated").take(40),
                lanzou?.optString("url")?.takeIf{it.isNotBlank()},lanzou?.optString("password")?.takeIf{it.isNotBlank()},name)
        }
        fun latest(json:String,current:String,includePreview:Boolean):AppRelease? {
            val installed=ReleaseVersion.parse(current)?:error("当前版本号无法识别")
            val rows=JSONArray(json);val candidates=mutableListOf<Pair<ReleaseVersion,AppRelease>>()
            for(i in 0 until minOf(rows.length(),100)){
                val row=rows.optJSONObject(i)?:continue
                if(row.optBoolean("draft"))continue
                val tag=row.optString("tag_name");val v=ReleaseVersion.parse(tag)?:continue
                if(v<=installed||(!includePreview&&(row.optBoolean("prerelease")||v.pre.isNotEmpty())))continue
                val page=row.optString("html_url");if(!AppLinks.releaseUrl(page))continue
                val assets=row.optJSONArray("assets")?:JSONArray();val apks=mutableListOf<JSONObject>();var checksums:String?=null
                for(j in 0 until minOf(assets.length(),100)){
                    val a=assets.optJSONObject(j)?:continue;val name=a.optString("name");val url=a.optString("browser_download_url")
                    if(!AppLinks.releaseUrl(url)||!url.startsWith(AppLinks.PROJECT+"/releases/download/"))continue
                    if(name.endsWith(".apk",true)&&!name.contains("debug",true)&&!name.contains("usb",true)&&a.optLong("size") in 1..262144000)apks+=a
                    if(name in setOf("SHA256SUMS.txt","SHA256SUMS"))checksums=url
                }
                val apk=apks.singleOrNull();val digest=apk?.optString("digest")?.takeIf{it.matches(Regex("sha256:[a-fA-F0-9]{64}"))}?.substringAfter(':')?.lowercase()
                candidates+=v to AppRelease(row.optLong("id").toString(),tag.removePrefix("v"),row.optString("name").ifBlank{tag}.take(160),row.optString("body").take(16000),page,
                    apk?.optString("browser_download_url"),apk?.optLong("size")?:0,digest,checksums,row.optString("published_at").take(40))
            }
            return candidates.maxByOrNull{it.first}?.second
        }
        fun checksum(text:String,assetName:String):String?=text.lineSequence().mapNotNull { line->
            val match=Regex("^([a-fA-F0-9]{64})[ \\t]+\\*?(.+)$").matchEntire(line.trim())?:return@mapNotNull null
            if(match.groupValues[2]==assetName)match.groupValues[1].lowercase()else null
        }.toList().singleOrNull()
    }
}
data class AppAnnouncement(val id:String,val title:String,val body:String,val publishedAt:String) {
    companion object {
        fun parse(json:String,versionCode:Long):List<AppAnnouncement> {
            val root=JSONObject(json);require(root.optInt("schemaVersion")==1){"公告格式暂不支持"}
            val a=root.getJSONArray("announcements");val result=mutableListOf<AppAnnouncement>()
            for(i in 0 until minOf(a.length(),50)){
                val row=a.optJSONObject(i)?:continue
                val id=row.optString("id");val title=row.optString("title");val body=row.optString("body")
                if(!id.matches(Regex("[A-Za-z0-9._-]{1,80}"))||title.isBlank()||title.length>160||body.isBlank()||body.length>12000)continue
                if(versionCode<row.optLong("minVersionCode",0)||versionCode>row.optLong("maxVersionCode",Long.MAX_VALUE))continue
                result+=AppAnnouncement(id,title,body,row.optString("publishedAt").take(40))
            }
            return result.distinctBy{it.id}
        }

        /**
         * 远程「更新说明」：与 announcements 同一个 JSON，顶层 releaseNotes 字段。
         * 这样改说明只需 push 到 GitHub，不必重新打包 APK。
         *
         * [version] 是当前安装的版本名。只有 `releaseNotes.version` 与它**一致**时才采用：
         * 否则远端还停留在上一版时，新装的 App 会把旧版公告当成自己的更新说明显示
         * （0.1.5 首次实测到的错乱）。不一致即返回 null，调用方回退到 APK 内置文本。
         */
        fun parseReleaseNotes(json:String,version:String):String? = runCatching{
            val root=JSONObject(json)
            if(root.optInt("schemaVersion")!=1)return@runCatching null
            val notes=root.optJSONObject("releaseNotes")?:return@runCatching null
            if(notes.optString("version").trim()!=version)return@runCatching null
            val text=notes.optString("body").trim()
            if(text.isBlank()||text.length>20000)null else text
        }.getOrNull()
    }
}
