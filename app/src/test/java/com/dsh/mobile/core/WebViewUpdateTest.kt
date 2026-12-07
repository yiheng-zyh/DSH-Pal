package com.dsh.mobile.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * WebView 体检与「去更新」的判定。
 *
 * 这里的每条断言都对应一个真实用户处境：老机型没商店、有商店但版本过低、
 * 已经够新不该再弹提示、以及「点了跳转到底会开什么」。做错任何一条，
 * 用户要么被推去一个点不动的按钮，要么落进浏览器看白页。
 */
class WebViewUpdateTest {
    private fun info(major: Int, play: Boolean = true, system: Boolean = true, version: String = "$major.0.0.0") =
        WebViewUpdate.Info("com.google.android.webview", version, major, system, play)

    @Test
    fun `outdated starts below the required major`() {
        assertTrue(info(79).outdated)
        assertFalse(info(80).outdated)
        assertFalse(info(140).outdated)
    }

    @Test
    fun `unknown version is not treated as outdated`() {
        // 读不到版本时不能报「过低」：那会把正常设备吓一跳，而且用户无法自证。
        assertFalse(info(0).outdated)
    }

    @Test
    fun `updatable needs both outdated and a store`() {
        assertTrue(info(79, play = true).updatable)
        assertFalse(info(79, play = false).updatable)
        assertFalse(info(120, play = true).updatable)
    }

    @Test
    fun `verdict tells the truth for each case`() {
        assertTrue(WebViewUpdate.verdict(info(120)).contains("正常"))
        assertTrue(WebViewUpdate.verdict(info(79, play = true)).contains("商店"))
        val noStore = WebViewUpdate.verdict(info(79, play = false))
        assertTrue(noStore.contains("系统"))
        assertTrue(WebViewUpdate.verdict(null).contains("读不到"))
    }

    @Test
    fun `upgrade detection compares majors, not strings`() {
        assertTrue(WebViewUpdate.upgraded(info(79), info(120)))
        assertTrue(WebViewUpdate.upgraded(info(79), info(80)))
        assertFalse(WebViewUpdate.upgraded(info(79), info(79)))
        assertFalse(WebViewUpdate.upgraded(info(79), null))
        // 已经够新：即使版本号没变也算完成（例如系统把 120.1 修成 120.2）
        assertTrue(WebViewUpdate.upgraded(info(120), info(120)))
    }

    @Test
    fun `summary carries version and package so support can copy it`() {
        val text = info(79, version = "79.0.3945.116").summary
        assertTrue(text.contains("79"))
        assertTrue(text.contains("79.0.3945.116"))
        assertTrue(text.contains("com.google.android.webview"))
    }

    @Test
    fun `required major matches the js syntax boundary used elsewhere`() {
        assertEquals(80, WebViewUpdate.REQUIRED_MAJOR)
        assertEquals(79, PageErrorText.LEGACY_MAX_MAJOR)
    }

    @Test
    fun `store jump is detected by scheme`() {
        // 2026-12-07 真机：不带 setPackage 的 market:// 会弹选择器，用户可能落进浏览器；
        // 网页版 play.google.com 在国內是白页。现在入口只有两种 scheme：
        // market（商店）或 package（系统应用信息页）。
        assertTrue(WebViewUpdate.jumpsToStore("market"))
        assertFalse(WebViewUpdate.jumpsToStore("package"))
        assertFalse(WebViewUpdate.jumpsToStore(null))
    }
}
