package com.dsh.mobile.core

/**
 * 页面「挂没挂上」的三个状态。
 *
 * 这是此前完全缺失的一维信号：原来的探针只回答「网络通不通」
 * （`fetch` 一个 HEAD 看 HTTP 状态），而手机端最难受的那种故障恰恰是
 * **网络完全正常、页面却是空白壁纸** —— 电脑端 DSH 重启后，
 * WebView 里的前端壳子没重新渲染，探针一路绿灯，界面一片空白，
 * 用户只能手动杀 App。所以要把「DOM 里到底有没有东西」单独测出来。
 */
enum class MountState {
    /** `document.body` 都不在：导航进行中或整页崩了。 */
    NO_BODY,

    /** 有 body 但没有任何可见文字、也没有输入框：典型的空白壁纸。 */
    EMPTY,

    /** 有内容（文字或编辑器）：正常。不细究是哪一屏，免得和用户抢方向盘。 */
    CONTENT;

    val looksAlive: Boolean get() = this == CONTENT

    companion object {
        fun parse(raw: String?): MountState? {
            val text = raw?.trim()?.lowercase().orEmpty()
            return when (text) {
                "no-body" -> NO_BODY
                "empty" -> EMPTY
                "content" -> CONTENT
                else -> null // 老版本脚本不带这个字段：当成「没测到」，绝不据此刷新
            }
        }
    }
}

/** 一次判定的结论。[reload]=true 表示这一轮该刷新页面了。 */
data class MountDecision(val reload: Boolean, val reason: String, val attempts: Int)

/**
 * 空白页自愈看门狗（纯逻辑，可单测）。
 *
 * 设计约束来自真实故障与既有代码的教训：
 *  1. **不能靠「连接断开」触发。** 出问题时 socket 是连着的、业务接口还通，
 *     所以判据只能是「DOM 里没东西」本身。
 *  2. **不能永久放弃。** 老逻辑 `attempts < 2` 用完就静默，用户回来看到的是
 *     一个永远空白的界面。这里改成：前两次快速重试（1 分钟冷却），
 *     之后退到 5 分钟一次**但永不停止** —— 用户可能半小时后才回到手机上。
 *  3. **不能抢用户的输入。** 有草稿、有文件在上传、页面正忙时不刷新（由调用方
 *     传入 [observe] 的 `blocked`）。而且这些状态下页面必然有内容，本身也不会
 *     进入空白判定。
 *  4. **测不到就不动。** `mount == null`（老脚本/探针超时）一律不刷新，
 *     宁可不动也不能在正常页面上乱刷新。
 */
class PageMountWatchdog(
    private val blankWindowMs: Long = 20_000,
    private val quickCooldownMs: Long = 60_000,
    private val steadyCooldownMs: Long = 300_000,
    private val quickAttempts: Int = 2,
) {
    var attempts: Int = 0
        private set

    // 用 -1 当"还没开始"的哨兵。**不能用 0**：调用方给的是 elapsedRealtime()，
    // 开机后几毫秒就检查时它可能真的是 0，那样"计时起点"会一直被重置，
    // 空白页永远攒不够窗口（这个坑是单测直接抓出来的）。
    private var blankSince: Long = -1
    private var lastReloadAt: Long = -1

    /**
     * 喂一次观测结果。
     * @param mount 本次探针看到的 DOM 状态；null = 没测到
     * @param now 单调时钟（`SystemClock.elapsedRealtime()`），不要用墙上时间
     * @param blocked 当前是否被「用户正在输入/传输」之类保护条件挡住
     */
    fun observe(mount: MountState?, now: Long, blocked: Boolean): MountDecision {
        if (mount == null || mount.looksAlive || blocked) {
            blankSince = -1
            return MountDecision(false, "", attempts)
        }
        if (blankSince < 0) blankSince = now
        val blankFor = now - blankSince
        if (blankFor < blankWindowMs) return MountDecision(false, "", attempts)
        val cooldown = if (attempts < quickAttempts) quickCooldownMs else steadyCooldownMs
        if (lastReloadAt >= 0 && now - lastReloadAt < cooldown) return MountDecision(false, "", attempts)
        val what = if (mount == MountState.NO_BODY) "页面没有 body" else "页面空白"
        // 这里**不**累加次数：真正刷新成功后才 [commit]。
        // 否则「决定刷新 → 发现有草稿 → 放弃」也会吃掉一次重试额度，
        // 用户回来时正好卡在额度用尽的那一刻（这正是老版本永久空白的原因之一）。
        return MountDecision(true, "$what 已 ${blankFor / 1000} 秒，准备第 ${attempts + 1} 次自动恢复", attempts + 1)
    }

    /** 真的刷新了才记账：次数 +1，冷却从现在算起。 */
    fun commit(now: Long): Int {
        attempts++
        lastReloadAt = now
        blankSince = -1
        return attempts
    }

    /** 页面已经正常渲染（或用户换了入口）：计数清零，下次故障重新从「快速」开始。 */
    fun reset() {
        attempts = 0
        blankSince = -1
        lastReloadAt = -1
    }
}
