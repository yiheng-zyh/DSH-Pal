package com.dsh.mobile.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 空白页自愈的判定逻辑。
 *
 * 这条链路的每一次误判都会直接打断用户正在做的事（刷新会丢页面状态），
 * 而每一次漏判就是「手机端只剩壁纸、只能杀 App」重演。所以两个方向都要钉住：
 * 该刷的时候一定刷，不该刷的时候一次都不许刷。
 */
class PageMountWatchdogTest {
    private fun watchdog() = PageMountWatchdog(blankWindowMs = 20_000, quickCooldownMs = 60_000, steadyCooldownMs = 300_000, quickAttempts = 2)

    @Test
    fun `mount state parsing rejects unknown scripts`() {
        assertEquals(MountState.NO_BODY, MountState.parse("no-body"))
        assertEquals(MountState.EMPTY, MountState.parse(" EMPTY "))
        assertEquals(MountState.CONTENT, MountState.parse("content"))
        assertNull(MountState.parse(null))
        assertNull(MountState.parse(""))
        // 老版本脚本没有这个字段：必须当成「没测到」，而不是「空白」。
        assertNull(MountState.parse("null"))
    }

    @Test
    fun `content keeps the watchdog quiet forever`() {
        val dog = watchdog()
        var now = 1_000L
        repeat(120) {
            assertFalse(dog.observe(MountState.CONTENT, now, blocked = false).reload)
            now += 12_000
        }
        assertEquals(0, dog.attempts)
    }

    @Test
    fun `missing measurement never triggers a reload`() {
        val dog = watchdog()
        var now = 0L
        repeat(60) {
            assertFalse(dog.observe(null, now, blocked = false).reload)
            now += 30_000
        }
        assertEquals(0, dog.attempts)
    }

    @Test
    fun `blank page reloads only after the window elapses`() {
        val dog = watchdog()
        assertFalse(dog.observe(MountState.EMPTY, 0, blocked = false).reload)
        assertFalse(dog.observe(MountState.EMPTY, 10_000, blocked = false).reload)
        val decision = dog.observe(MountState.EMPTY, 20_000, blocked = false)
        assertTrue(decision.reload)
        assertTrue(decision.reason.contains("空白"))
        assertEquals(1, decision.attempts)
        // 没 commit 之前不算用掉额度。
        assertEquals(0, dog.attempts)
    }

    @Test
    fun `blocked observation resets the blank timer`() {
        val dog = watchdog()
        assertFalse(dog.observe(MountState.EMPTY, 0, blocked = false).reload)
        // 用户在输入 → 计时清零，之后要重新攒满一整个窗口。
        assertFalse(dog.observe(MountState.EMPTY, 15_000, blocked = true).reload)
        assertFalse(dog.observe(MountState.EMPTY, 25_000, blocked = false).reload)
        assertTrue(dog.observe(MountState.EMPTY, 45_000, blocked = false).reload)
    }

    @Test
    fun `commit starts a cooldown and escalates it after two quick tries`() {
        val dog = watchdog()
        // 第一次看到空白只是「开始计时」，要再过满一个窗口才动手。
        assertFalse(dog.observe(MountState.NO_BODY, 20_000, blocked = false).reload)
        assertTrue(dog.observe(MountState.NO_BODY, 40_000, blocked = false).reload)
        assertEquals(1, dog.commit(40_000))
        // 冷却期内即使已经空白很久，也不许再刷。
        assertFalse(dog.observe(MountState.NO_BODY, 52_000, blocked = false).reload)
        assertFalse(dog.observe(MountState.NO_BODY, 72_000, blocked = false).reload)
        // 60 秒冷却过去，才允许第二次。
        assertTrue(dog.observe(MountState.NO_BODY, 100_000, blocked = false).reload)
        assertEquals(2, dog.commit(100_000))
        // 第三次退到 5 分钟档。
        assertFalse(dog.observe(MountState.NO_BODY, 112_000, blocked = false).reload)
        assertFalse(dog.observe(MountState.NO_BODY, 132_000, blocked = false).reload)
        assertFalse(dog.observe(MountState.NO_BODY, 240_000, blocked = false).reload)
        assertTrue(dog.observe(MountState.NO_BODY, 400_000, blocked = false).reload)
    }

    @Test
    fun `it never gives up permanently`() {
        // 旧逻辑 attempts<2 用完就静默，用户半小时后回来看到永久空白。
        // 这里要求：就算失败 20 次，仍然会继续自愈。
        val dog = watchdog()
        var now = 0L
        var reloads = 0
        repeat(20) {
            now += 10_000 // 第一次看到空白 → 开始计时
            dog.observe(MountState.EMPTY, now, blocked = false)
            now += 20_000 // 窗口已满
            val decision = dog.observe(MountState.EMPTY, now, blocked = false)
            assertTrue("第 ${it + 1} 轮应该还在自愈", decision.reload)
            reloads++
            dog.commit(now)
            now += 301_000 // 5 分钟冷却过去
        }
        assertEquals(20, reloads)
        assertEquals(20, dog.attempts)
    }

    @Test
    fun `reset makes the next failure fast again`() {
        val dog = watchdog()
        dog.commit(0)
        dog.commit(1)
        assertEquals(2, dog.attempts)
        dog.reset()
        assertEquals(0, dog.attempts)
        // reset 之后重新走「快速」档：一满 20 秒窗口就能触发。
        assertFalse(dog.observe(MountState.EMPTY, 1_000, blocked = false).reload)
        assertTrue(dog.observe(MountState.EMPTY, 21_000, blocked = false).reload)
    }
}
