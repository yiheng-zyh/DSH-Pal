package com.dsh.mobile.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 网关版本判定的回归测试。
 *
 * 这里钉住的都是「错了不会被发现」的地方：
 *  - 版本未知（旧网关没有版本号字段）必须算**过低**，否则用户永远看不到提示；
 *  - 拿不到（未配对/断网）**不能**算过低，否则会把"问不到"说成"你版本太旧"；
 *  - `0.1.10` 必须比 `0.1.9` 新（按字符串比会判反）。
 */
class GatewayUpdateTest {
    @Test
    fun `版本号按数字段比较，不是按字符串`() {
        assertTrue(GatewayUpdate.compare("0.1.10", "0.1.9") > 0)
        assertTrue(GatewayUpdate.compare("0.1.9", "0.1.10") < 0)
        assertTrue(GatewayUpdate.compare("v1.2.3", "1.2.3") == 0)
        assertTrue(GatewayUpdate.compare("0.2", "0.1.9") > 0)
    }

    @Test
    fun `版本未知一律算过低`() {
        assertTrue(GatewayUpdate.belowMinimum(null))
        assertTrue(GatewayUpdate.belowMinimum(""))
        assertTrue(GatewayUpdate.belowMinimum("0.0.9"))
        assertFalse(GatewayUpdate.belowMinimum("0.1.0"))
        assertFalse(GatewayUpdate.belowMinimum("0.2.0"))
    }

    @Test
    fun `连不上或没权限时不判过低`() {
        // known=false：只是这一次问不到（未配对、断网、403），不能据此催用户去电脑上折腾。
        assertFalse(GatewayUpdate.Snapshot(known = false).belowMinimum)
        assertFalse(GatewayUpdate.Snapshot(known = false, detail = "HTTP 403").belowMinimum)
    }

    @Test
    fun `旧网关有控制面但没有版本区，判为过低`() {
        // 0.1.0 之前的网关：control 存在、update 缺失 → known=true 且 version=null。
        val legacy = GatewayUpdate.Snapshot(known = true, version = null, remoteUpgrade = false)
        assertTrue(legacy.belowMinimum)
        assertFalse(legacy.remoteUpgrade)
    }

    @Test
    fun `达标网关不提示，且能远程升级`() {
        val current = GatewayUpdate.Snapshot(
            known = true, version = "0.1.0", latest = "0.1.0",
            updateAvailable = false, remoteUpgrade = true,
        )
        assertFalse(current.belowMinimum)
        assertFalse(current.newerExists)
    }

    @Test
    fun `有新版但已达最低要求时只提示更新，不算强制`() {
        val newer = GatewayUpdate.Snapshot(
            known = true, version = "0.1.0", latest = "0.1.2",
            updateAvailable = true, remoteUpgrade = true, autoApply = true,
        )
        assertFalse(newer.belowMinimum)
        assertTrue(newer.newerExists)
    }
}
