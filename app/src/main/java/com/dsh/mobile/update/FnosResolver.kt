package com.dsh.mobile.update

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.dsh.mobile.core.RunLog
import java.net.URI
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull

/**
 * 飞牛（fnOS）文件夹分享：用**隐藏 WebView** 走完「打开分享页 → 进文件夹 → 点下载」，
 * 把最终的 APK 直链交给 OkHttp 下载。
 *
 * ── 为什么是 WebView 而不是直接调 API ──
 * 飞牛的分享接口（`POST /s/<code>/api/v1/share/list`）要求 `authx` 签名头，
 * 签名 = `hash(固定盐 + path + nonce + timestamp + hash(body) + apiKey)`。
 * 盐和 apiKey 都能从打包 JS 里解出来（apiKey 是字节数组 XOR 247），但那个 `hash`
 * 不是 MD5、也不是 SHA256（2026-12-09 两种都试过，服务端仍判 `invalid sign`）。
 * 与其继续啃混淆代码（而且飞牛一升级就失效），不如让页面**自己算签名**：
 * 我们只做"点它该点的地方"，然后从 DownloadListener 接住直链。
 * 这条路径对页面改版也比逆向稳 —— 改的只是按钮位置，不是签名算法。
 *
 * ── 为什么"永远只放最新安装包"就够 ──
 * 分享链接指向的是**文件夹**，App 每次都在里面找 `.apk` 结尾的文件，所以换包不必换链接。
 * 版本号与 sha256 仍由元数据（download.json）给出，安装前 UpdateInstaller 会核对
 * 包名 / 版本 / 签名 —— 文件夹里放了别的包也会被拒。
 *
 * 只在需要通过它下载时创建，用完即销毁；不读用户数据、不登录。
 */
object FnosResolver {
    private val main = Handler(Looper.getMainLooper())

    /** 桌面 UA：飞牛分享页是同一套 SPA，桌面版元素更稳定、也不会弹"用 App 打开"。 */
    private const val UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    /** 轮询次数 × 间隔：SPA 首屏 + 进文件夹各要一次渲染。 */
    private const val ROUNDS = 12
    private const val INTERVAL_MS = 1200L

    /**
     * 解析出 APK 直链。
     *
     * @param shareUrl 文件夹分享链接（`https://…/s/<code>`）
     * @param folderHint 文件夹名（空 = 直接用根列表里唯一的文件夹）
     * @return 直链；任何一步没走通都返回 null，由调用方如实报失败
     */
    suspend fun resolveApk(context: Context, shareUrl: String, folderHint: String = ""): String? =
        withTimeoutOrNull(90_000) {
            suspendCancellableCoroutine { cont ->
                val done = AtomicBoolean(false)
                var webView: WebView? = null

                fun finish(url: String?) {
                    if (!done.compareAndSet(false, true)) return
                    main.post { runCatching { webView?.destroy() } }
                    if (cont.isActive) cont.resume(url) {}
                }

                main.post {
                    runCatching {
                        val wv = WebView(context.applicationContext)
                        webView = wv
                        configure(wv)
                        wv.setDownloadListener(DownloadListener { url, _, _, _, _ ->
                            RunLog.info("Fnos", "download url=${url.take(100)}")
                            finish(url)
                        })
                        wv.webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                                !isSameShareHost(request.url.toString(), shareUrl)
                            override fun onPageFinished(view: WebView, url: String) {
                                RunLog.info("Fnos", "page=${url.take(100)}")
                                drive(view, folderHint, 0) { hit -> if (hit) Unit }
                            }
                        }
                        wv.loadUrl(shareUrl)
                    }.onFailure { finish(null) }
                }
                cont.invokeOnCancellation { main.post { runCatching { webView?.destroy() } } }
            }
        }

    /**
     * 一轮驱动：先找文件夹点进去，再找 `.apk` 行点它的下载；都没有就点「下载全部」。
     * 每一步都把结果写日志，便于对着真机核对到底停在哪。
     */
    private fun drive(view: WebView, folderHint: String, round: Int, onHit: (Boolean) -> Unit) {
        if (round >= ROUNDS) {
            RunLog.warn("Fnos", "gave up after $round rounds")
            onHit(false)
            return
        }
        view.evaluateJavascript(script(folderHint)) { raw ->
            val value = raw?.trim()?.removeSurrounding("\"")?.replace("\\/", "/").orEmpty()
            RunLog.info("Fnos", "round=$round step=$value")
            // 点完给页面一点时间出结果；下载若被触发会走 DownloadListener
            view.postDelayed({ drive(view, folderHint, round + 1, onHit) }, INTERVAL_MS)
        }
    }

    /**
     * 页面内脚本。刻意**按文本匹配**而不是靠 class 名：
     * 飞牛是 React 应用，class 是构建产物（每次升级都可能变），文本（文件夹名 / .apk / 下载）稳定。
     */
    private fun script(folderHint: String): String {
        val hint = folderHint.replace("\\", "\\\\").replace("'", "\\'")
        return """
            (function(){
              try{
                var hint='$hint'.toLowerCase();
                var nodes=[].slice.call(document.querySelectorAll('a,button,[role="button"],tr,div,span'));
                var leaf=function(e){return e&&e.children&&e.children.length===0;};
                var txt=function(e){return ((e&&e.textContent)||'').trim();};
                // 1) 还没进文件夹：点文件夹名（优先用调用方给的 hint）
                var folder=nodes.find(function(e){
                  if(!leaf(e))return false;
                  var s=txt(e);
                  if(!s||s.length>40)return false;
                  return hint? s.toLowerCase().indexOf(hint)>=0 : /pal/i.test(s);
                });
                var hasApk=nodes.some(function(e){return leaf(e)&&/\.apk\$/i.test(txt(e));});
                if(folder && !hasApk){ folder.click(); return 'CLICK_FOLDER:'+txt(folder).slice(0,20); }
                // 2) 已经在文件夹里：点 .apk 那一行
                var apkRow=nodes.find(function(e){return leaf(e)&&/\.apk\$/i.test(txt(e));});
                if(apkRow){ apkRow.click(); return 'CLICK_APK:'+txt(apkRow).slice(0,24); }
                // 3) 兜底：点「下载全部」
                var all=nodes.find(function(e){return leaf(e)&&/^下载全部\$/.test(txt(e));});
                if(all){ all.click(); return 'CLICK_ALL'; }
                return 'IDLE:'+((document.body&&document.body.innerText)||'').replace(/\s+/g,' ').slice(0,90);
              }catch(e){ return 'ERR:'+(e&&e.message?e.message:e); }
            })();
        """.trimIndent()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(wv: WebView) {
        wv.settings.javaScriptEnabled = true
        wv.settings.domStorageEnabled = true
        wv.settings.userAgentString = UA
        wv.settings.cacheMode = WebSettings.LOAD_DEFAULT
        CookieManager.getInstance().setAcceptCookie(true)
        wv.layout(0, 0, 1, 1)
    }

    /**
     * 只放行分享站点自身（飞牛的分享页会在同域内跳端口）。
     *
     * **不要在这里写死具体域名**：那是使用者自己的私有地址，写进源码就等于公开。
     * 判据改为「与传入的分享链接同域或它的子域」，域名只存在于运行时配置里。
     */
    private fun isSameShareHost(url: String, base: String): Boolean = runCatching {
        val u = URI(url)
        val b = URI(base)
        if (u.scheme != "https") return false
        val host = u.host ?: return false
        val root = b.host ?: return false
        host == root || host.endsWith(".$root")
    }.getOrDefault(false)
}
