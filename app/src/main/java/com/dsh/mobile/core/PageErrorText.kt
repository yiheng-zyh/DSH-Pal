package com.dsh.mobile.core

/**
 * 页面脚本报错 → 给用户看的一句话。
 *
 * 为什么要单独做这件事（2026-12-07 真机取证）：LG V500N / Android 10 / WebView 79 上，
 * DSH 前端会在**运行时拼代码**（模板串里带 `?.`，随后交给 Function/eval 解析），
 * 请求期的降级编译改不到字符串内容，于是页面永远挂不上，而界面只写
 * 「页面运行出错，可打开设置查看日志」—— 用户根本不知道该去更新 WebView。
 *
 * 判据只有两条，宁可少说也不猜：
 *   - 报错里出现 `Unexpected token` 之类**语法错**；
 *   - 当前 WebView 主版本 ≤ 79（Chrome 80 才支持可选链）。
 */
object PageErrorText {
    /** WebView 79 及以下不支持 `?.` / `??`（Chrome 80 才支持）。 */
    const val LEGACY_MAX_MAJOR = 79

    fun forMessage(message: String, chromeMajor: Int): String {
        val text = message.trim()
        val syntaxIssue = text.contains("Unexpected token", ignoreCase = true) ||
            text.contains("SyntaxError", ignoreCase = true) ||
            text.contains("没通过语法检查")
        val legacy = chromeMajor in 1..LEGACY_MAX_MAJOR
        return when {
            syntaxIssue && legacy ->
                "系统 WebView 版本过低（当前 Chrome $chromeMajor，DSH 界面需要 ≥ 80）：" +
                    "请到应用商店更新「Android System WebView」后重试；" +
                    "若该机型已停止更新，可安装新版 Chrome 或换一台设备"
            syntaxIssue ->
                "页面脚本解析失败（可能是 WebView 版本过旧）：更新系统 WebView 或 Chrome 后重试"
            else -> "页面运行出错，可打开设置查看日志"
        }
    }

    /** 从 UA 里取 Chrome 主版本；取不到返回 0（视为未知）。 */
    fun chromeMajor(userAgent: String): Int =
        Regex("Chrome/(\\d+)").find(userAgent)?.groupValues?.get(1)?.toIntOrNull() ?: 0
}
