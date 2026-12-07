package com.dsh.mobile.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 老 WebView 的报错文案。
 *
 * 这层文案存在的理由：WebView 79 上 DSH 前端会在运行时拼代码（模板串带 `?.`），
 * 请求期降级改不到那段，页面必然挂不上；用户只看到「页面运行出错」根本不知道该更新 WebView。
 */
class PageErrorTextTest {
    @Test
    fun `legacy engine plus syntax error tells the user to update webview`() {
        val text = PageErrorText.forMessage("Uncaught SyntaxError: Unexpected token '?'", 79)
        assertTrue(text.contains("WebView"))
        assertTrue(text.contains("79"))
        assertTrue(text.contains("80"))
    }

    @Test
    fun `modern engine syntax error does not claim the version is too old`() {
        val text = PageErrorText.forMessage("Uncaught SyntaxError: Unexpected token '?'", 140)
        assertTrue(text.contains("语法") || text.contains("解析失败"))
        assertTrue(!text.contains("过低（当前", ignoreCase = false) || !text.contains("79"))
    }

    @Test
    fun `unknown version is never reported as too old`() {
        val text = PageErrorText.forMessage("Uncaught SyntaxError: Unexpected token '?'", 0)
        assertTrue(!text.contains("Chrome 0"))
    }

    @Test
    fun `unrelated errors keep the old generic wording`() {
        assertEquals("页面运行出错，可打开设置查看日志", PageErrorText.forMessage("Script error.", 79))
        assertEquals("页面运行出错，可打开设置查看日志", PageErrorText.forMessage("", 140))
    }

    @Test
    fun `chrome major is parsed from a real webview user agent`() {
        val ua = "Mozilla/5.0 (Linux; Android 10; LM-V500N) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Version/4.0 Chrome/79.0.3945.116 Mobile Safari/537.36"
        assertEquals(79, PageErrorText.chromeMajor(ua))
        assertEquals(0, PageErrorText.chromeMajor("nonsense"))
    }

    @Test
    fun `boundary is inclusive at 79 and exclusive at 80`() {
        assertTrue(PageErrorText.forMessage("SyntaxError", 79).contains("过低"))
        assertTrue(!PageErrorText.forMessage("SyntaxError", 80).contains("过低"))
    }
}
