package com.dsh.mobile.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 远程重启协议层的单测。
 *
 * 这些断言看起来琐碎，但每一条都对应一种「用户在外面、只有一条链路」的场景：
 * 把「电脑端太旧」当成「网络不好」会让用户白等，把「已经在重启」当成失败
 * 会让用户连点五次 —— 每次都把一个半启动的 DSH 再杀一遍。
 */
class RestartProtocolTest {
    @Test
    fun `stage parsing is case insensitive and rejects unknown`() {
        assertEquals(RestartPhase.LISTENING, RestartPhase.parse(" listening "))
        assertEquals(RestartPhase.DONE, RestartPhase.parse("DONE"))
        assertNull(RestartPhase.parse("restarting"))
        assertNull(RestartPhase.parse(""))
        assertNull(RestartPhase.parse(null))
    }

    @Test
    fun `only done and failed are terminal`() {
        val terminal = RestartPhase.values().filter { it.terminal }
        assertEquals(listOf(RestartPhase.DONE, RestartPhase.FAILED), terminal)
    }

    @Test
    fun `progress never goes backwards along the happy path`() {
        val order = listOf(
            RestartPhase.ACCEPTED, RestartPhase.STOPPING, RestartPhase.STOPPED,
            RestartPhase.LAUNCHING, RestartPhase.LISTENING, RestartPhase.READY, RestartPhase.DONE,
        )
        val values = order.map { it.progress }
        assertEquals(values.sorted(), values)
        assertEquals(100, RestartPhase.DONE.progress)
        assertEquals(0, RestartPhase.FAILED.progress)
    }

    @Test
    fun `sse payload is parsed from the gateway frame`() {
        val event = RestartProtocol.parseEvent("""{"runId":"abc","phase":"launching","message":" 正在启动 ","seq":3}""")
        assertEquals(RestartPhase.LAUNCHING, event?.phase)
        assertEquals("正在启动", event?.message)
        assertEquals(3, event?.seq)
    }

    @Test
    fun `a broken frame is dropped instead of crashing the dialog`() {
        assertNull(RestartProtocol.parseEvent("{not json"))
        assertNull(RestartProtocol.parseEvent("""{"runId":"abc"}"""))
        assertNull(RestartProtocol.parseEvent(""))
    }

    @Test
    fun `accepted restart returns the run id`() {
        val start = RestartProtocol.parseStart(202, """{"ok":true,"runId":"deadbeef","durationHintMs":45000}""")
        assertTrue(start.ok)
        assertEquals("deadbeef", start.runId)
        assertTrue(RestartProtocol.canRetry(start) || !start.ok)
    }

    @Test
    fun `accepted without a run id is a failure, not a silent success`() {
        // 没有 runId 就没法订阅进度，界面必须当成失败，否则用户盯着一个永远不动的进度条。
        val start = RestartProtocol.parseStart(202, "{}")
        assertFalse(start.ok)
    }

    @Test
    fun `auth required is distinguishable from a network failure`() {
        val start = RestartProtocol.parseStart(401, """{"ok":false,"error":"auth-required"}""")
        assertTrue(start.authRequired)
        assertFalse(start.ok)
        // 需要登录时不该给「再试一次」，得先让用户去登录。
        assertFalse(RestartProtocol.canRetry(start))
    }

    @Test
    fun `missing cookie and rejected cookie give different advice`() {
        // 「App 没取到凭据」和「凭据被电脑端拒绝」处理方式不同：
        // 前者是页面还没加载完（真机上第一次试就是这个），后者是登录态过期。
        val missing = RestartProtocol.parseStart(401, """{"ok":false,"error":"no-cookie"}""")
        val rejected = RestartProtocol.parseStart(401, """{"ok":false,"error":"auth-required"}""")
        assertTrue(missing.authRequired)
        assertTrue(rejected.authRequired)
        assertTrue(missing.message.contains("登录凭据"))
        assertTrue(rejected.message.contains("登录校验"))
        assertNotEquals(missing.message, rejected.message)
    }

    @Test
    fun `already running reports busy and keeps the run id`() {
        val start = RestartProtocol.parseStart(409, """{"ok":false,"error":"busy","runId":"cafe"}""")
        assertTrue(start.busy)
        assertEquals("cafe", start.runId)
        assertFalse(RestartProtocol.canRetry(start))
    }

    @Test
    fun `rate limit carries a wait hint and defaults when the body is silent`() {
        val explicit = RestartProtocol.parseStart(429, """{"error":"rate-limited","retryAfterMs":42000}""")
        assertEquals(42000L, explicit.retryAfterMs)
        val fallback = RestartProtocol.parseStart(429, "")
        assertTrue(fallback.retryAfterMs > 0)
    }

    @Test
    fun `outdated desktop is told to update, not to retry`() {
        val start = RestartProtocol.parseStart(404, "")
        assertTrue(start.unsupported)
        assertFalse(start.ok)
    }

    @Test
    fun `every failure status has a non-empty explanation`() {
        for (status in listOf(400, 401, 403, 404, 409, 429, 500, 502, 503)) {
            val start = RestartProtocol.parseStart(status, "")
            assertTrue("HTTP $status 必须给出可行动的说明", start.message.isNotBlank())
        }
    }

    @Test
    fun `describe falls back per stage when the gateway sends no message`() {
        for (phase in RestartPhase.values()) {
            assertTrue("阶段 $phase 缺少本地兜底文案", RestartProtocol.describe(phase, "  ").isNotBlank())
        }
        assertEquals("网关原文", RestartProtocol.describe(RestartPhase.STOPPING, "网关原文"))
    }

    @Test
    fun `status snapshot is parsed from the gateway reply`() {
        val snapshot = RestartProtocol.parseStatus(
            """{"ok":true,"phase":"stopping","run":{"id":"r1","phase":"stopping","startedAt":1764600000000}}""",
        )
        assertEquals("r1", snapshot?.runId)
        assertEquals(RestartPhase.STOPPING, snapshot?.phase)
        assertEquals(1764600000000L, snapshot?.startedAt)
    }

    @Test
    fun `status without a live run parses to null, not a fake run`() {
        assertNull(RestartProtocol.parseStatus("""{"ok":true,"phase":"idle","run":null}"""))
        assertNull(RestartProtocol.parseStatus("""{"ok":true,"phase":"idle"}"""))
        assertNull(RestartProtocol.parseStatus(""))
        assertNull(RestartProtocol.parseStatus("not json"))
    }
}
