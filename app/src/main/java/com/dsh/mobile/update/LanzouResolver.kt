package com.dsh.mobile.update

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.dsh.mobile.core.RunLog
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/**
 * 解析蓝奏云分享文件夹里某个文件的真实下载直链。
 *
 * 分两段：文件夹列表用 OkHttp 直接拉（filemoreajax 接口，参数内嵌在分享页），
 * 拿到目标文件的分享页 URL；后半段（文件页 → /tp/ 中转 → CDN「验证并下载」）带 JS
 * 验证码，纯 HTTP 不可靠，交给一个 1x1 隐藏 WebView 走真实浏览器环境，靠
 * [DownloadListener] 拦截最终下载请求，把直链和 Cookie 交还 OkHttp 做带进度条下载与校验。
 *
 * 只读分享页，不登录、不写用户数据；解析完即销毁 WebView。失败返回 null，调用方兜底 GitHub。
 */
object LanzouResolver {
    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
        .followRedirects(true).build()
    private const val UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36"
    /** 桌面 UA：只有桌面版详情页才插入"无需密码"的 `/fn` 下载 iframe。 */
    private const val DESKTOP_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    suspend fun resolve(context: Context, folderUrl: String, password: String, apkName: String): Pair<String, String>? {
        val filePage = runCatching { findFilePage(folderUrl, password, apkName) }.getOrNull() ?: return null
        return withTimeoutOrNull(60_000) { suspendCancellableCoroutine { cont ->
            val done = AtomicBoolean(false)
            var webView: WebView? = null
            fun finish(result: Pair<String, String>?) {
                if (!done.compareAndSet(false, true)) return
                main.post { runCatching { webView?.destroy() } }
                if (cont.isActive) cont.resume(result) {}
            }
            main.post {
                runCatching {
                    val wv = WebView(context.applicationContext)
                    webView = wv
                    configure(wv)
                    wv.setDownloadListener(DownloadListener { url, _, _, _, _ ->
                        val cookie = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull().orEmpty()
                        finish(url to cookie)
                    })
                    wv.webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                            !isAllowedHost(request.url.toString())
                        override fun onPageFinished(view: WebView, url: String) {
                            RunLog.info("Lanzou", "page=${url.take(120)}")
                            when {
                                /**
                                 * 新版中转页 `/fn?...`：自己发取链请求，**不依赖页面按钮**。
                                 * 2026-12-09 实测：旧实现找 `#ddown`/`#submit`，而新版详情页
                                 * 既没有这两个元素，下载区还塞在 iframe 里 —— 于是永远等不到下载回调。
                                 * 这一页里能直接读到 wp_sign / ajaxdata，按它自己的参数 POST 一次即可。
                                 */
                                /**
                                 * `/fn` 页：**立刻同步取链**，不等页面自己跑。
                                 * 实测该页会很快跳回详情页（token 短时效），轮询 DOM 根本来不及；
                                 * 而它内联脚本里的 `wp_sign`/`ajaxdata` 在加载完成那一刻就能读到。
                                 * 取到的是 CDN 入口，交给 WebView 跟随 302，真实地址由 DownloadListener 捕获。
                                 */
                                url.contains("/fn?") -> resolveViaAjaxFiles(view, password) { direct -> finish(direct) }
                                url.contains("/tp/") -> resolveDirectFromTp(view, password) { direct -> finish(direct) } // 新版中转页
                                // 新版详情页：先找下载用的 iframe；找不到再退回旧版点击逻辑
                                else -> openDownloadFrameOrClick(view)
                            }
                        }
                    }
                    wv.webChromeClient = object : WebChromeClient() {
                        override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean { result.confirm(); return true }
                        override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean { result.confirm(); return true }
                    }
                    wv.loadUrl(filePage)
                }.onFailure { finish(null) }
            }
            cont.invokeOnCancellation { main.post { runCatching { webView?.destroy() } } }
        } }
    }

    /** OkHttp 拉分享页 + filemoreajax 列表，返回目标 APK 的分享页绝对 URL。 */
    private fun findFilePage(folderUrl: String, password: String, apkName: String): String? {
        val u = java.net.URI(folderUrl)
        val base = "${u.scheme}://${u.host}"
        val page = get(folderUrl, folderUrl) ?: return null
        fun rx(p: String): String? = Regex(p).find(page)?.groupValues?.get(1)
        val fid = rx("filemoreajax\\.php\\?file=(\\d+)") ?: return null
        val uid = rx("'uid':'(\\d+)'") ?: return null
        val puid = rx("'puid':'([^']+)'") ?: return null
        val t = rx("=\\s*'(\\d{10})'") ?: return null
        val k = rx("=\\s*'([a-f0-9]{32})'") ?: return null
        val form = FormBody.Builder()
            .add("lx", "2").add("fid", fid).add("uid", uid).add("puid", puid)
            .add("pg", "1").add("rep", "0").add("t", t).add("k", k)
            .add("up", "1").add("ls", "1").add("pwd", password).build()
        val req = Request.Builder().url("$base/filemoreajax.php?file=$fid")
            .header("User-Agent", UA).header("Referer", folderUrl).post(form).build()
        val json = http.newCall(req).execute().use { it.body?.string() } ?: return null
        val root = JSONObject(json)
        if (root.optString("zt") != "1") return null
        val arr = root.optJSONArray("text") ?: return null
        for (i in 0 until arr.length()) {
            val row = arr.optJSONObject(i) ?: continue
            if (row.optString("name_all") == apkName) {
                val id = row.optString("id")
                return if (id.startsWith("http")) id else "$base/$id"
            }
        }
        return null
    }

    private fun get(url: String, referer: String): String? = runCatching {
        http.newCall(Request.Builder().url(url).header("User-Agent", UA).header("Referer", referer).build())
            .execute().use { it.body?.string() }
    }.getOrNull()

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(wv: WebView) {
        wv.settings.javaScriptEnabled = true
        wv.settings.domStorageEnabled = true
        /**
         * 用**桌面 UA**：`/fn` 这条"无需提取密码"的下载 iframe 只在桌面版详情页里出现
         * （2026-12-09 实测：移动 UA 只给一个按钮，点进去是我方拿不到密码的 `/tp/` 页）。
         * 这里与 HTTP 部分刻意不同 —— 那条路径用于 filemoreajax，移动/桌面都能用。
         */
        wv.settings.userAgentString = DESKTOP_UA
        // 换 UA 后必须绕开缓存：之前用默认（桌面）UA 拿到的 768 字节简化页会被缓存，
        // 不清就会一直命中那份"没有取链脚本"的页面，看着像 UA 改了没用。
        wv.settings.cacheMode = WebSettings.LOAD_NO_CACHE
        runCatching { wv.clearCache(true) }
        CookieManager.getInstance().setAcceptCookie(true)
        wv.layout(0, 0, 1, 1)
    }

    /**
     * 新版详情页：下载入口在 iframe（`.ifr2`）里，页面本身没有按钮。
     * 先拿到 iframe 的 src 直接跳过去（同域），拿不到才退回旧版的按钮点击。
     *
     * iframe 是异步插入的，onPageFinished 时可能还没出现 —— 所以重试两次再放弃。
     */
    private fun openDownloadFrameOrClick(view: WebView, attempt: Int = 0) {
        view.evaluateJavascript(
            """
            (function(){
              var f=document.querySelector('iframe.ifr2,div.ifr iframe');
              var src=f?f.getAttribute('src'):null;
              return src?('FRAME:'+src):'';
            })();
            """.trimIndent()
        ) { raw ->
            val value = raw?.trim()?.removeSurrounding("\"")?.replace("\\/", "/").orEmpty()
            RunLog.info("Lanzou", "detail attempt=$attempt probe=${value.take(80)}")
            when {
                value.startsWith("FRAME:") -> {
                    val src = value.removePrefix("FRAME:")
                    val absolute = runCatching {
                        java.net.URL(java.net.URI(view.url).toURL(), src).toString()
                    }.getOrNull()
                    RunLog.info("Lanzou", "open frame ${absolute?.take(90)}")
                    if (absolute != null) view.loadUrl(absolute) else clickDownload(view)
                }
                /**
                 * **先等 iframe，别急着点按钮**。
                 *
                 * 2026-12-09 踩到：详情页里的 `/fn` iframe 是 JS 动态插入的，onPageFinished
                 * 那一刻还不存在；而一旦先找到 `#submit` 就点，会被带到 `/tp/` 中转页，
                 * 那条路要求"提取密码"，自动更新用不了。
                 * 所以给 iframe 最多 4 次、每次 800ms 的机会，真没有才退回点击。
                 */
                attempt < 4 -> view.postDelayed({ openDownloadFrameOrClick(view, attempt + 1) }, 800)
                else -> {
                    RunLog.warn("Lanzou", "no /fn frame after retries; fallback to legacy click")
                    clickDownload(view)
                }
            }
        }
    }

    /**
     * 从 `/fn?...` 中转页直接取直链。
     *
     * 参数全部来自该页自己的脚本（`wp_sign` / `ajaxdata` / `kdns` / file id），
     * 用同步 XHR 省掉一层回调。任何一步不满足就 `done(null)`，让上层如实报失败
     * —— 绝不猜一个地址出来。
     */
    /**
     * `/fn?` 中转页：**先让页面自己跑完**（它自己会请求 `ajaxfiles.php` 并把结果写成
     * `#tourl` 里的链接），我们只轮询读取那个链接。
     *
     * 为什么不再自己发 XHR：这条链路的最后一跳是 CDN（`developerN.lanrar.com`），
     * 它对纯 HTTP 客户端有反爬（响应头 `X-Tengine-Error: denied by http_custom` +
     * `acw_tc` cookie），必须是**浏览器环境**才算得通。让页面跑完再取它算好的地址，
     * 拿到的就是浏览器认可的直链。
     */
    private fun resolveDirectFromFn(view: WebView, password: String, done: (Pair<String, String>?) -> Unit, attempt: Int = 0) {
        view.evaluateJavascript(
            """
            (function(){
              var a=document.querySelector('#tourl a[href]');
              if(a&&a.href&&String(a.href).indexOf('javascript')<0) return 'HREF:'+a.href;
              var t=(document.getElementById('tourl')||{}).textContent||'';
              var m=/(https?:\/\/[^\s"']{20,})/.exec(t);
              if(m) return 'TEXT:'+m[1];
              return '';
            })();
            """.trimIndent()
        ) { raw ->
            val value = raw?.trim()?.removeSurrounding("\"")?.replace("\\/", "/").orEmpty()
            val direct = when {
                value.startsWith("HREF:") -> value.removePrefix("HREF:")
                value.startsWith("TEXT:") -> value.removePrefix("TEXT:")
                else -> ""
            }
            if (direct.startsWith("http")) {
                RunLog.info("Lanzou", "fn href=${direct.take(80)} -> navigate in webview")
                /**
                 * **先把 WebView 导航到这个地址，不要直接 finish。**
                 *
                 * 它是 CDN 入口（`developerN.lanrar.com?…`），必须由浏览器带着反爬 cookie
                 * （`acw_tc`）访问一次，才会 302 到真实文件；用 OkHttp 直连会被
                 * `X-Tengine-Error: denied by http_custom` 挡回 HTML。
                 * 真正的文件地址留给 DownloadListener 在 302 之后捕获。
                 */
                view.loadUrl(direct)
                return@evaluateJavascript
            }
            // 给页面 6 次机会（它内部还有一次 ajaxfiles 请求）
            if (attempt < 6) {
                view.postDelayed({ resolveDirectFromFn(view, password, done, attempt + 1) }, 1000)
            } else {
                RunLog.warn("Lanzou", "fn page gave no link after retries; trying direct api")
                resolveViaAjaxFiles(view, password, done)
            }
        }
    }

    /**
     * 兜底：自己在 `/fn` 页里 POST `ajaxfiles.php` 取链。
     * CDN 有反爬时这条通常拿不到可下载的地址，仅作诊断用。
     */
    private fun resolveViaAjaxFiles(view: WebView, password: String, done: (Pair<String, String>?) -> Unit) {
        view.evaluateJavascript(
            """
            (function(){
              try{
                var html=document.documentElement.innerHTML;
                var sign=(/wp_sign\s*=\s*'([^']+)'/.exec(html)||[])[1]||'';
                var key=(/ajaxdata\s*=\s*'([^']+)'/.exec(html)||[])[1]||'';
                var kd=(/var\s+kdns\s*=\s*(\d+)/.exec(html)||[])[1]||'1';
                var fid=(/ajaxfiles\.php\?file=(\d+)/.exec(html)||[])[1]||'';
                if(!sign||!fid) return '';
                var x=new XMLHttpRequest();
                x.open('POST','/ajaxfiles.php?file='+fid,false);
                x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
                x.send('action=downprocess&websignkey='+encodeURIComponent(key)
                  +'&signs='+encodeURIComponent(key)
                  +'&sign='+encodeURIComponent(sign)
                  +'&websign=2&kd='+kd+'&ves=1');
                if(x.status!==200) return '';
                var j=JSON.parse(x.responseText);
                if(String(j.zt)!=='1') return '';
                var dom=j.dom||'';
                var u=j.url||'';
                if(!u) return '';
                if(u.indexOf('http')===0) return u;
                return String(dom).replace(/\/+$/,'')+u;
              }catch(e){ return ''; }
            })();
            """.trimIndent()
        ) { raw ->
            val direct = raw?.trim()?.removeSurrounding("\"")?.replace("\\/", "/").orEmpty()
            RunLog.info("Lanzou", "ajaxfiles direct=${direct.take(80)}")
            if (direct.startsWith("http")) {
                // 同上：CDN 入口必须由 WebView 走一趟（acw cookie + 302），
                // 真实文件地址在 DownloadListener 里拿。
                view.loadUrl(direct)
            } else {
                done(null)
            }
        }
    }

    /**
     * 新版 `/tp/` 中转页：直接调它的取链接口，**不点页面按钮**。
     *
     * 2026-12-09 摸清的结构（该页自己的 `pwd()` 函数）：
     *   POST https://apifile2.woozooo.com/ajaxfile.php?file=<fid>
     *   data: action=downprocess & sign=<页内 vidksek> & p=<提取密码> & kd=1
     *   成功: {zt:'1', dom:'https://cdn…', url:'…'} → 直链 = dom + "/file/" + url
     *
     * 走接口而不是点按钮的原因：新版页面按钮只负责"展开密码框"，真正的取链在 AJAX 里；
     * 靠点击 + 等待回调在真机上不可靠（按钮 id 与结构三番五次在改）。
     *
     * 密码不对时接口返回 `inf`（如「密码错误」），把它作为诊断理由带出去 ——
     * 界面上就能显示"解析失败：密码错误"而不是含糊的超时。
     */
    private fun resolveDirectFromTp(view: WebView, password: String, done: (Pair<String, String>?) -> Unit) {
        val quoted = password.replace("\\", "\\\\").replace("'", "\\'")
        view.evaluateJavascript(
            """
            (function(pwd){
              try{
                var html=document.documentElement.innerHTML;
                var sign=(/var\s+vidksek\s*=\s*'([^']+)'/.exec(html)||[])[1]||'';
                var fid=(/ajaxfile\.php\?file=(\d+)/.exec(html)||[])[1]||'';
                if(!sign||!fid) return 'ERR:no-sign len='+html.length+' vid='+(html.indexOf('vidksek')>=0?1:0)+' ajax='+(html.indexOf('ajaxfile')>=0?1:0)+' fid='+fid;
                var x=new XMLHttpRequest();
                x.open('POST','https://apifile2.woozooo.com/ajaxfile.php?file='+fid,false);
                x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
                x.send('action=downprocess&sign='+encodeURIComponent(sign)
                  +'&p='+encodeURIComponent(pwd)+'&kd=1');
                if(x.status!==200) return 'ERR:http'+x.status;
                var j=JSON.parse(x.responseText);
                if(String(j.zt)!=='1') return 'ERR:'+(j.inf||'取链失败');
                var u=j.url||'';
                if(!u) return '';
                if(String(u).indexOf('http')===0) return u;
                return String(j.dom||'').replace(/\/+$/,'')+'/file/'+u;
              }catch(e){ return 'ERR:ex '+(e&&e.message?e.message:e); }
            })('$quoted');
            """.trimIndent()
        ) { raw ->
            val value = raw?.trim()?.removeSurrounding("\"")?.replace("\\/", "/").orEmpty()
            RunLog.info("Lanzou", "tp result=${value.take(90)}")
            if (value.startsWith("http")) {
                val cookie = runCatching { CookieManager.getInstance().getCookie(value) }.getOrNull().orEmpty()
                done(value to cookie)
            } else {
                if (value.startsWith("ERR:")) RunLog.warn("Lanzou", "tp rejected: ${value.removePrefix("ERR:")}")
                done(null)
            }
        }
    }

    /** 文件页：把下载按钮的 href 设好并点击，进入 /tp/。 */
    private fun clickDownload(view: WebView) {
        view.evaluateJavascript("""
        (function(){
          var s=document.getElementById('ddown')||document.getElementById('submit');
          if(s){ if(s.onmousedown)s.onmousedown(); if(s.onclick)s.onclick(); s.click(); }
        })();
        """.trimIndent(), null)
    }

    /** /tp/ 中转页：直链 = vkjxld+hyggid(+lanosso)。直接导航触发下载拦截；若遇验证页再 down_r。 */
    private fun clickAndVerify(view: WebView) {
        view.evaluateJavascript("""
        (function(){
          var s=document.getElementById('submit');
          if(s){ if(s.onmousedown)s.onmousedown(); if(s.onclick)s.onclick(); }
          var href=(s&&s.href&&s.href.indexOf('#')<0)?s.href:((typeof vkjxld!=='undefined'&&typeof hyggid!=='undefined')?(vkjxld+hyggid+(typeof lanosso!=='undefined'?lanosso:'')):null);
          if(href){ location.href=href; return; }
          if(typeof down_r==='function'){ down_r(1); }
        })();
        """.trimIndent(), null)
    }

    private fun isLanzouHost(url: String): Boolean = runCatching {
        val h = java.net.URI(url).host ?: return false
        listOf("lanzoul.com", "lanzou.com", "lanzouc.com", "lanosso.com", "dmpdmp.com",
            "ilanzou.com", "woozooo.com", "bakstotre.com").any { h == it || h.endsWith(".$it") }
    }.getOrDefault(false)

    /**
     * 是否允许 WebView 继续导航。
     *
     * 必须放行 CDN 域（`lanrar.com` / `lanzouc.com`）：新版下载流程最后一步是页面自己
     * 跳到 CDN 直链，那里才有 `Content-Disposition` 让 WebView 触发 DownloadListener。
     * 2026-12-09 之前这里只放行蓝奏主域，**CDN 跳转被当成"外部链接"拦掉**，
     * 于是永远等不到下载回调 —— 表现为解析超时，跟密码问题混在一起很难分辨。
     */
    private fun isAllowedHost(url: String): Boolean {
        if (isLanzouHost(url)) return true
        return runCatching {
            val h = java.net.URI(url).host ?: return false
            listOf("lanrar.com", "lanzouc.com", "lanzoui.com", "lanzoux.com", "dmpdmp.com",
                "bakstotre.com", "lanzoup.com", "lanzouw.com").any { h == it || h.endsWith(".$it") }
        }.getOrDefault(false)
    }
}
