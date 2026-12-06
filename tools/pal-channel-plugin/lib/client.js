/**
 * DSH Pal 通道切换 —— 浏览器半边。
 *
 * 本文件对齐**本机已正常工作**的 dsh-plugin-workbuddy 的写法（2026-11-04）：
 *   1. `window.__ModuleLoader__.load({ id, factory })`
 *   2. factory 里 `var module = { exports: {} }`
 *   3. **exports.apply / exports.inject 挂 exports 上**，然后 `return module.exports`
 *   4. 注册必须包在 `ctx.slots.inject('<槽位>', () => ctx.slots.register(...))` 里 ——
 *      workbuddy 注释原话：「注册一个还没声明的槽会直接抛错、整个纤维失败，
 *      面板就静默消失了」。这正是前几版"注册了但界面没东西"的根因。
 *   5. 槽位绑定键是 `name`，不是 `key`。
 *
 * 浏览器半的 console.error 用户在界面上看不到，所以所有失败都通过
 * /api/pal-channel/client-log 落到 host 的日志文件里，避免再次静默失败。
 */
window.__ModuleLoader__.load({
  id: "dsh-pal-channel",
  factory: function (require) {
    "use strict";
    var module = { exports: {} };
    var exports = module.exports;

    var React;
    try {
      React = require("react");
    } catch (error) {
      React = globalThis.React;
      if (!React) throw new Error("dsh-pal-channel: react unavailable");
    }

    var NS = "pal-channel";
    var zh = {
      nav: "公网入口",
      hint:
        "公网入口决定手机从外面怎么连到这台电脑。两条通道由同一个远程访问插件提供，" +
        "切换只改它公布的地址，不影响已配对的设备。",
      loading: "读取中…",
      unavailable: "未获取到通道状态（host 半可能未就绪）",
      domestic: "国内 frp（推荐）",
      domesticHint: "走自建隧道，国内速度快，出门也能连",
      cloudflare: "Cloudflare 隧道",
      cloudflareHint: "走 Cloudflare，域名固定但延迟较高",
      current: "当前",
      switching: "切换中…",
      switched: "已切换公布地址，重启 DSH 后生效（已配对设备的地址不变）",
      failed: "切换失败",
      address: "当前公布地址",
      channelsNav: "PAL 网关管理",
      channelsHint:
        "这台电脑目前有哪几条路能让手机连上、各自现在什么状态。状态来自网关实测与文件事实，" +
        "不是猜的：直连看「网关有没有真的绑上监听」，隧道看「当前配置走哪条」。",
      channelsLoading: "读取通道状态…",
      channelsUnavailable: "暂时读不到通道状态（网关或插件未就绪）",
      phaseCurrent: "当前公布",
      phaseReady: "已开启",
      phaseAvailable: "可切换公布",
      phaseUnconfigured: "未配置",
      phasePending: "已开启但未监听",
      phaseUnknown: "外部未验证",
      phaseBlocked: "外部连不上",
      phaseOff: "未开启",
      phaseAppManaged: "手机端管理",
      groupPublic: "公网",
      groupDirect: "直连",
      groupMesh: "组网",
      turnOn: "开启",
      turnOff: "关闭",
      working: "处理中…",
      ipv6Health: "本机公网 IPv6",
      gatewayHealth: "remote-access 网关",
      gatewayRunning: "运行中",
      gatewayStopped: "未运行",
      gatewayMissing: "未安装/未配置",
      ipv6Count: "个公网地址",
      ipv6None: "没有公网 IPv6",
      versionLabel: "插件版本",
      checkUpdate: "检查更新",
      checkingUpdate: "检查中…",
      updateLatest: "已是最新",
      updateAvailable: "有新版本",
      updateFailed: "检查失败（网络不可达，可稍后重试）",
      openRelease: "打开发布页",
      directToggleHint: "开关会写 remote-access 配置，网关 5 秒内热生效，不需要重启 DSH。",
      notesTitle: "更新内容",
      updateNow: "立即更新",
      confirmUpdate: "确认更新（会整仓拉取代码）",
      updating: "更新中…",
      updateDone: "已更新，重启 DSH 后生效",
      updateNoChange: "已是最新，没有文件变化",
      updateCancelled: "已取消（有未提交改动，或不是 git 安装）",
      cancel: "取消",
      noticeTitle: "DSH Pal 通道插件有更新",
      noticeMeta: "当前版本",
      noticeLater: "稍后",
      noticeUpdate: "立即更新",
      noticeUpdating: "更新中…",
      noticeDone: "已更新，重启 DSH 后生效",
      noticeUpToDate: "已是最新版本",
      // 本地开发装法（link: 指向源码库，无 remote）不是故障，不能说成"更新失败"。
      noticeLocalOnly: "当前是本地开发装法，无需更新",
      noticeCancel: "取消",
      noticeClose: "知道了",
      switchTo: "改由这条公布",
      showHelp: "怎么办",
      hideHelp: "收起",
      showSetup: "配置说明",
      openDoc: "打开完整文档",
      customPlaceholder: "https://你的域名（如 https://ds.example.com）",
      customSave: "保存",
      customClear: "清除",
      customSaving: "保存中…",
      customSaved: "已保存，网关 5 秒内生效；该域名已登记进 trustedHosts",
      customInvalid: "地址不合法：必须是 https:// 加域名（不能是 IP 或自签证书）",
      tunnelGroupTitle: "公网隧道（同一时间只公布一条）",
      tunnelGroupHint:
        "切换只决定对外公布哪一个地址（二维码和新配对指向哪条），" +
        "不会改已配对设备正在用的地址，也不会让它们掉线。" +
        "隧道进程是否在后台运行由系统决定，与这里的选择无关。",
      // ---- Sakura nodes (inside the domestic frp card) ----
      nodesTitle: "Line node",
      nodesHint: "Switch to multi-line when a single-carrier node is unreachable. Control is measured here; carriers are estimated.",
      nodesLoading: "Probing",
      nodesEmpty: "No data",
      nodesRefresh: "Refresh",
      nodesRefreshing: "Probing",
      nodesSwitch: "Switch",
      nodesSwitchConfirm: "Confirm",
      nodesCurrent: "Current",
      nodesRecommended: "Best",
      nodesControl: "Control",
      nodesLoad: "Load",
      nodesUnreachable: "down",
      nodesService: "Service",
      nodesServiceOk: "up",
      nodesServiceBad: "down",
      nodesSwitching: "Switching",
      nodesSwitched: "Switched; frpc reconnects shortly",
      nodesSwitchFailed: "Switch failed",
      nodesNotConfigured: "No Sakura tunnel configured",
      nodesMulti: "Multi",
      nodesUnicom: "Unicom",
      nodesTelecom: "Telecom",
      nodesMobile: "Mobile",
      nodesUnknownCarrier: "Unknown",
      nodesProbeJustNow: "Probed just now",
      nodesProbePrefix: "Probed",
      nodesAgeJustNow: "just now",
      nodesAgeMinutes: "min ago",
      nodesAgeStale: "stale",
      nodesBasis: "Baseline",
      nodesCross: "cross",
      nodesColNode: "Node",
      nodesColCarrier: "Line",
      nodesColControl: "Ctrl",
      nodesColLoad: "Load",
      nodesColLatency: "Estimated latency (ms)",
      nodesColAction: "",
      // ---- 樱花节点（整合在「国内 frp 隧道」卡片内）----
      nodesTitle: "线路节点",
      nodesHint: "单线节点跨网不通时换三线/多线。控制端口为本机实测，三网为推算。",
      nodesLoading: "探测中",
      nodesEmpty: "无数据",
      nodesRefresh: "刷新",
      nodesRefreshing: "探测中",
      nodesSwitch: "切换",
      nodesSwitchConfirm: "确认切换",
      nodesCurrent: "当前",
      nodesRecommended: "推荐",
      nodesControl: "控制端口",
      nodesLoad: "负载",
      nodesUnreachable: "不通",
      nodesService: "服务入口",
      nodesServiceOk: "通",
      nodesServiceBad: "不通",
      nodesSwitching: "切换中",
      nodesSwitched: "已切换，frpc 数秒内重连",
      nodesSwitchFailed: "切换失败",
      nodesNotConfigured: "未配置樱花隧道",
      nodesMulti: "三线",
      nodesUnicom: "联通",
      nodesTelecom: "电信",
      nodesMobile: "移动",
      nodesUnknownCarrier: "未知",
      nodesProbeJustNow: "刚刚探测",
      nodesProbePrefix: "探测于",
      nodesAgeJustNow: "刚刚",
      nodesAgeMinutes: "分钟前",
      nodesAgeStale: "已过期",
      nodesBasis: "基准",
      nodesCross: "跨网",
      nodesColNode: "节点",
      nodesColCarrier: "线路",
      nodesColControl: "控制",
      nodesColLoad: "负载",
      nodesColLatency: "三网推算 (ms)",
      nodesColAction: "",
    };
    var en = {
      nav: "Public entry",
      hint:
        "The public entry decides how your phone reaches this computer from outside. " +
        "Switching only changes the published address and keeps paired devices.",
      loading: "Reading…",
      unavailable: "Channel status unavailable",
      domestic: "Domestic frp (recommended)",
      domesticHint: "Self-hosted tunnel, fast in China",
      cloudflare: "Cloudflare tunnel",
      cloudflareHint: "Cloudflare relay, higher latency",
      current: "Current",
      switching: "Switching…",
      switched: "Switched. Restart DSH to take effect",
      failed: "Switch failed",
      address: "Published address",
      channelsNav: "PAL Gateway",
      channelsHint:
        "Which routes can reach this computer right now, and what state each one is in. " +
        "Direct links report what the gateway actually bound; tunnels report the configured route.",
      channelsLoading: "Reading channels…",
      channelsUnavailable: "Channel status unavailable (gateway or plugin not ready)",
      phaseCurrent: "Published",
      phaseReady: "On",
      phaseAvailable: "Can publish",
      phaseUnconfigured: "Not configured",
      phasePending: "On but not listening",
      phaseUnknown: "Not verified externally",
      phaseBlocked: "Unreachable externally",
      phaseOff: "Off",
      phaseAppManaged: "Managed on phone",
      groupPublic: "Public",
      groupDirect: "Direct",
      groupMesh: "Mesh",
      turnOn: "Turn on",
      turnOff: "Turn off",
      working: "Working…",
      ipv6Health: "Public IPv6 on this PC",
      gatewayHealth: "remote-access gateway",
      gatewayRunning: "Running",
      gatewayStopped: "Not running",
      gatewayMissing: "Not installed/configured",
      ipv6Count: "public addresses",
      ipv6None: "no public IPv6",
      versionLabel: "Plugin version",
      checkUpdate: "Check for updates",
      checkingUpdate: "Checking…",
      updateLatest: "Up to date",
      updateAvailable: "Update available",
      updateFailed: "Check failed (network unreachable, retry later)",
      openRelease: "Open release page",
      directToggleHint:
        "Toggling writes the remote-access config; the gateway hot-reloads within 5s, no DSH restart needed.",
      notesTitle: "What's new",
      updateNow: "Update now",
      confirmUpdate: "Confirm update (pulls the repo)",
      updating: "Updating…",
      updateDone: "Updated. Restart DSH to take effect",
      updateNoChange: "Already up to date",
      updateCancelled: "Cancelled (uncommitted changes or not a git install)",
      cancel: "Cancel",
      noticeTitle: "DSH Pal channel plugin update available",
      noticeMeta: "Current version",
      noticeLater: "Later",
      noticeUpdate: "Update now",
      noticeUpdating: "Updating…",
      noticeDone: "Updated. Restart DSH to take effect",
      noticeUpToDate: "Already up to date",
      switchTo: "Publish via this",
      showHelp: "What to do",
      hideHelp: "Hide",
      showSetup: "Setup guide",
      openDoc: "Open full docs",
      customPlaceholder: "https://your.domain (e.g. https://ds.example.com)",
      customSave: "Save",
      customClear: "Clear",
      customSaving: "Saving…",
      customSaved: "Saved. The gateway switches within 5s; the domain is now in trustedHosts",
      customInvalid: "Invalid address: must be https:// plus a domain (not an IP or self-signed cert)",
      tunnelGroupTitle: "Public tunnels (one published at a time)",
      tunnelGroupHint:
        "Switching only decides which address is published (what the QR code and new pairings " +
        "point to). It does not change the address an already-paired device uses, and does not " +
        "disconnect it. Whether a tunnel process runs in the background is decided by the system, " +
        "not by this choice.",
    };

    var t = function (k) {
      return k;
    };
    var setT = function (fn) {
      t = fn;
    };

    // 样式一律走 --dsw-alias-* 令牌（官方样式契约），字面量只作老宿主兜底。
    var S = {
      box: { padding: "4px 2px", color: "var(--dsw-alias-label-primary, #c9d1d9)" },
      hint: {
        fontSize: "12.5px",
        lineHeight: "1.65",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
        margin: "0 0 12px",
      },
      option: {
        display: "block",
        width: "100%",
        textAlign: "left",
        padding: "11px 14px",
        marginBottom: "8px",
        borderRadius: "8px",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        background: "transparent",
        color: "inherit",
        font: "inherit",
        cursor: "pointer",
      },
      optionActive: {
        border: "1px solid var(--dsw-alias-button-primary-fill, #4d6bfe)",
        background: "var(--dsw-alias-bg-layer-1, #0d1117)",
      },
      title: { display: "block", fontSize: "14px" },
      sub: {
        display: "block",
        fontSize: "12px",
        marginTop: "2px",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
      },
      meta: {
        fontSize: "12px",
        marginTop: "6px",
        wordBreak: "break-all",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
      },
      message: {
        fontSize: "12px",
        marginTop: "8px",
        color: "var(--dsw-alias-label-primary, #c9d1d9)",
      },
      error: { color: "var(--dsw-alias-state-error-primary, #f85149)" },
      rowBox: {
        padding: "9px 0",
        borderBottom: "1px solid var(--dsw-alias-border-l1, #21262d)",
      },
      noteLine: {
        fontSize: "12px",
        lineHeight: "1.7",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
        paddingLeft: "2px",
      },
      helpBox: {
        marginTop: "8px",
        padding: "10px 12px",
        borderRadius: "8px",
        background: "var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.03))",
        border: "1px solid var(--dsw-alias-border-l1, #21262d)",
      },
      helpTitle: { fontSize: "12.5px", fontWeight: "600", marginBottom: "6px" },
      helpStep: {
        fontSize: "12px",
        lineHeight: "1.7",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
        marginBottom: "4px",
      },
      // 两条隧道「二选一」的视觉分组：左下角一个小标记线，表示这两条互斥。
      tunnelGroup: {
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        borderRadius: "10px",
        padding: "10px 12px 4px",
        marginBottom: "10px",
        background: "var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.02))",
      },
      tunnelGroupHead: {
        display: "flex",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: "10px",
        marginBottom: "6px",
      },
      tunnelGroupTitle: {
        fontSize: "12px",
        fontWeight: "600",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
      },
      tunnelGroupHint: {
        fontSize: "11.5px",
        lineHeight: "1.6",
        color: "var(--dsw-alias-label-tertiary, #6e7681)",
        marginBottom: "6px",
      },
      // 组内的行去掉自己的底部分隔线，避免和组合框边框重复。
      rowBoxInGroup: {
        padding: "8px 0",
        borderBottom: "none",
      },
      docLink: {
        display: "inline-block",
        marginTop: "6px",
        fontSize: "12px",
        color: "var(--dsw-alias-button-primary-fill, #4d6bfe)",
        textDecoration: "none",
      },
      input: {
        boxSizing: "border-box",
        width: "100%",
        marginTop: "8px",
        padding: "6px 9px",
        fontSize: "12.5px",
        borderRadius: "7px",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        background: "transparent",
        color: "inherit",
        font: "inherit",
      },
      inputRow: {
        display: "flex",
        gap: "8px",
        alignItems: "center",
        marginTop: "2px",
      },
      rowHead: {
        display: "flex",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: "8px",
      },
      rowName: { fontSize: "13.5px" },
      // 名称后的轻量提醒：11px、细边框、次要色，不占布局也不抢眼。
      noticeBadge: {
        display: "inline-block",
        marginLeft: "8px",
        padding: "0 7px",
        fontSize: "11px",
        lineHeight: "17px",
        borderRadius: "9px",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
        textDecoration: "none",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      phase: {
        fontSize: "12px",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
      },
      // ---- 节点网格 ----
      // 用 grid 而不是 flex：flex 在窄侧栏里必然换行，这正是用户说的「太丑」。
      // 列宽与 renderNodes 里的 NODE_GRID 必须一致。
      nodeGrid: {
        display: "grid",
        // 最后一列用固定宽（不是 1fr）：操作列的按钮宽度稳定，不需要弹性。
        // 第一位 minmax(0,1fr) 吃掉所有剩余空间给节点名 —— 写 1fr 会让
        // 内容把列撑宽并把按钮顶出边框（2026-11-29 用户截图反馈的溢出现象）。
        gridTemplateColumns: "minmax(0, 1fr) 42px 50px 44px 38px 38px 38px 46px",
        alignItems: "center",
        gap: "6px",
        padding: "5px 0",
        fontSize: "11.5px",
        lineHeight: "1.5",
        // border-box 必须显式写：否则 padding 会额外撑宽，在窄容器里正好差这一截。
        boxSizing: "border-box",
        // 330px = 固定列 296 + gap 42，节点名压到 0 时的极限。
        // 低于它才让外层横滑 —— 再收就得砍掉用户要看的列，那比横滑更糟。
        minWidth: "330px",
        borderBottom: "1px solid var(--dsw-alias-border-l1, #21262d)",
      },
      nodeGridHead: {
        fontSize: "11px",
        color: "var(--dsw-alias-label-tertiary, #6e7681)",
        borderBottom: "1px solid var(--dsw-alias-border-l1, #30363d)",
        paddingBottom: "4px",
        whiteSpace: "nowrap",
      },
      nodeGridCurrent: {
        background: "var(--dsw-alias-bg-layer-3, rgba(255,255,255,0.05))",
        borderRadius: "5px",
      },
      nodeName: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        // minWidth:0 是省略号生效的前提：grid 子项默认 min-width:auto 会拒绝收缩。
        minWidth: "0",
      },
      nodeNum: {
        textAlign: "right",
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-label-primary, #c9d1d9)",
      },
      nodeLatencyGood: {
        textAlign: "right",
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-state-success-primary, #3fb950)",
      },
      nodeLatencyCross: {
        textAlign: "right",
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-label-tertiary, #6e7681)",
      },
      nodeLatencyMuted: {
        textAlign: "right",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-label-tertiary, #6e7681)",
      },
      nodeCarrierMulti: {
        fontSize: "11px",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-state-success-primary, #3fb950)",
      },
      nodeCarrierSingle: {
        fontSize: "11px",
        whiteSpace: "nowrap",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
      },
      nodeBadgeBest: {
        display: "inline-block",
        marginLeft: "5px",
        padding: "0 5px",
        fontSize: "10px",
        lineHeight: "15px",
        borderRadius: "7px",
        border: "1px solid var(--dsw-alias-state-success-primary, #3fb950)",
        color: "var(--dsw-alias-state-success-primary, #3fb950)",
        verticalAlign: "middle",
      },
      nodeBadgeCurrent: {
        display: "inline-block",
        padding: "0 7px",
        fontSize: "10.5px",
        lineHeight: "16px",
        borderRadius: "8px",
        background: "var(--dsw-alias-button-primary-fill, #4d6bfe)",
        color: "#fff",
        whiteSpace: "nowrap",
      },
      nodeSwitchBtn: {
        font: "inherit",
        fontSize: "11px",
        padding: "2px 8px",
        borderRadius: "6px",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
        whiteSpace: "nowrap",
        flexShrink: 0,
      },
      nodeStatusBar: {
        fontSize: "11px",
        marginTop: "4px",
        marginBottom: "6px",
        color: "var(--dsw-alias-label-tertiary, #6e7681)",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      },
      url: {
        fontSize: "11.5px",
        marginTop: "2px",
        wordBreak: "break-all",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
      },
      btn: {
        fontSize: "12px",
        padding: "3px 10px",
        marginTop: "6px",
        borderRadius: "6px",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
      },
      sectionTitle: {
        fontSize: "13px",
        fontWeight: "600",
        margin: "14px 0 4px",
      },
      // ---- 更新提醒弹层（shell.overlay）-----------------------------------
      // 宿主的 overlay 是定位容器，必须自己 fixed 居中。dsh-connect-workbuddy 的
      // 注释里记过一次教训：画在 overlay 里不定位，会停在左上角成一个"没人认识的框"。
      noticeLayer: {
        position: "fixed",
        inset: "0",
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
      },
      noticeCard: {
        width: "min(460px, calc(100vw - 32px))",
        maxHeight: "calc(100vh - 64px)",
        overflow: "auto",
        background: "var(--dsw-alias-bg-layer-1, #161b22)",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        borderRadius: "12px",
        padding: "18px",
        boxShadow: "0 20px 60px rgba(0,0,0,0.45)",
        color: "var(--dsw-alias-label-primary, #c9d1d9)",
      },
      noticeTitle: { fontSize: "15px", fontWeight: "600", margin: "0 0 6px" },
      noticeMeta: {
        fontSize: "12.5px",
        color: "var(--dsw-alias-label-secondary, #8b949e)",
        marginBottom: "10px",
      },
      noticeNotes: {
        maxHeight: "220px",
        overflowY: "auto",
        margin: "8px 0 12px",
        padding: "10px 12px",
        borderRadius: "8px",
        background: "var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.03))",
        border: "1px solid var(--dsw-alias-border-l1, #21262d)",
      },
      noticeActions: {
        display: "flex",
        justifyContent: "flex-end",
        gap: "8px",
        marginTop: "12px",
      },
      primaryBtn: {
        fontSize: "13px",
        padding: "6px 14px",
        borderRadius: "7px",
        border: "1px solid var(--dsw-alias-button-primary-fill, #4d6bfe)",
        background: "var(--dsw-alias-button-primary-fill, #4d6bfe)",
        color: "#fff",
        cursor: "pointer",
      },
      linkBtn: {
        fontSize: "13px",
        padding: "6px 14px",
        borderRadius: "7px",
        border: "1px solid var(--dsw-alias-border-l1, #30363d)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
      },
    };

    function readStatus() {
      return fetch("/api/pal-channel/status", {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      })
        .then(function (r) {
          if (!r.ok) return null;
          return r.json().then(function (v) {
            return v && typeof v === "object" ? v : null;
          });
        })
        .catch(function () {
          return null;
        });
    }

    function requestSwitch(channel) {
      return fetch("/api/pal-channel/switch", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ channel: channel }),
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: r.ok, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }


    /** 读节点列表（只读缓存，不触发探测）。 */
    function readNodes() {
      return fetch("/api/pal-channel/nodes", {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: false, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 立即重探全部节点（慢，几秒到十几秒）。 */
    function refreshNodes() {
      return fetch("/api/pal-channel/nodes/refresh", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: "{}",
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: false, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 把隧道迁到指定节点（会改 provider 状态）。 */
    function switchNodes(nodeId) {
      return fetch("/api/pal-channel/nodes/switch", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ nodeId: nodeId }),
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: false, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 读连接通道总览（只读）。 */
    function readOverview() {
      return fetch("/api/pal-channel/overview", {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      })
        .then(function (r) {
          if (!r.ok) return null;
          return r.json().then(function (v) {
            return v && typeof v === "object" ? v : null;
          });
        })
        .catch(function () {
          return null;
        });
    }

    /** 直连开关：body 是「完整期望集合」而不是增量 —— 与 configure-direct.mjs 同语义。 */
    function requestDirect(payload) {
      return fetch("/api/pal-channel/direct", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: r.ok, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 检查插件更新：只读远端版本号，绝不自动下载或覆盖本机文件。 */
    function requestUpdateCheck() {
      return fetch("/api/pal-channel/update", {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: r.ok, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 应用更新：只在用户明确点了「立即更新」后调用。 */
    function requestUpdateApply() {
      return fetch("/api/pal-channel/update/apply", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: "{}",
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: r.ok, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 保存 / 清除自定义 HTTPS 入口。只允许本机桌面（服务端 fence 会再挡一层）。 */
    function requestCustomOrigin(origin) {
      return fetch("/api/pal-channel/custom-origin", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ origin: origin }),
      })
        .then(function (r) {
          return r.json().then(
            function (v) {
              return { ok: r.ok, status: r.status, body: v };
            },
            function () {
              return { ok: r.ok, status: r.status, body: null };
            },
          );
        })
        .catch(function (e) {
          return { ok: false, status: 0, body: { error: String(e) } };
        });
    }

    /** 状态点颜色只表达「真的不同」，不做装饰。 */
    var PHASE_COLOR = {
      current: "#3fb950",
      ready: "#3fb950",
      // 本机绑上了但还没证明外面能连进来 —— 必须是黄色，不能给绿色。
      unknown: "#d29922",
      available: "#8b949e",
      unconfigured: "#6e7681",
      pending: "#d29922",
      blocked: "#f85149",
      off: "#6e7681",
      "app-managed": "#8b949e",
    };
    var PHASE_KEY = {
      current: "phaseCurrent",
      ready: "phaseReady",
      unknown: "phaseUnknown",
      available: "phaseAvailable",
      unconfigured: "phaseUnconfigured",
      pending: "phasePending",
      blocked: "phaseBlocked",
      off: "phaseOff",
      "app-managed": "phaseAppManaged",
    };

    /**
     * 连接通道总览面板。
     *
     * 为什么它和「公网入口」是两个区块而不是一个：
     * 公网入口回答「我现在走哪条隧道、要不要切」；总览回答「我到底有哪几条路、
     * 每条什么状态」。前者的动作是切换（会动配置），后者大部分只是看（只有直连
     * 开关会写配置）。混在一个区块里会让用户以为自己每次打开设置都在改东西。
     */
    // ---- 更新提醒：心跳检查 + 前台弹层 ------------------------------------
    /** 客户端心跳间隔。服务端缓存 30 分钟，所以实际外网请求频率远低于此。 */
    var UPDATE_HEARTBEAT_MS = 10 * 60 * 1000;
    /** 「稍后」只压住这一个版本；下次发新版会再弹，不会永久静默。 */
    var DISMISS_KEY = "dsh-pal-channel:dismissed-version";

    function readDismissed() {
      try {
        return window.localStorage.getItem(DISMISS_KEY) || "";
      } catch (error) {
        return "";
      }
    }
    function writeDismissed(version) {
      try {
        if (version) window.localStorage.setItem(DISMISS_KEY, String(version));
      } catch (error) {
        // 隐私模式 / 壳内禁用 storage 时退化为仅本会话有效，不报错也不重复弹窗。
      }
    }

    /**
     * 更新提醒弹层（挂 `shell.overlay`，覆盖在对话之上）。
     *
     * 为什么必须有它：设置页里的「检查更新」要靠用户主动去点，而绝大多数用户
     * 不会点 —— 结果就是「装了旧版永远不知道」。所以这里做三件事：
     *   1. 打开 DSH 就自动检查一次，之后每 10 分钟一次（服务端缓存 30 分钟）；
     *   2. 有新版本时在前台弹层提示，用户可「立即更新」或「稍后」；
     *   3. 「稍后」只压住当前这个版本，下一个版本会重新提醒 —— 不能让用户不知情。
     */
    function UpdateNotice() {
      var state = React.useState({ data: null, dismissed: readDismissed() });
      var current = state[0];
      var setState = state[1];
      var applyingState = React.useState(false);
      var applying = applyingState[0];
      var setApplying = applyingState[1];
      var resultState = React.useState(null);
      var result = resultState[0];
      var setResult = resultState[1];

      React.useEffect(function () {
        var alive = true;
        var tick = function () {
          fetch("/api/pal-channel/update", {
            headers: { accept: "application/json" },
            credentials: "same-origin",
          })
            .then(function (r) {
              return r.ok ? r.json() : null;
            })
            .then(function (data) {
              if (!alive || !data) return;
              setState({ data: data, dismissed: readDismissed() });
            })
            .catch(function () {
              // 检查失败不打扰用户：网络不可达是常态，静默等下个心跳。
            });
        };
        tick();
        var timer = setInterval(tick, UPDATE_HEARTBEAT_MS);
        return function () {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      var data = current.data;
      if (!data || data.ok !== true || data.updateAvailable !== true) return null;
      var latest = String(data.latest || "");
      if (!latest || latest === current.dismissed) return null;

      var notes = Array.isArray(data.notes) ? data.notes : [];

      var onLater = function () {
        writeDismissed(latest);
        setState({ data: data, dismissed: latest });
      };

      var onUpdate = function () {
        if (applying) return;
        setApplying(true);
        setResult(null);
        fetch("/api/pal-channel/update/apply", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          credentials: "same-origin",
          body: "{}",
        })
          .then(function (r) {
            return r.json().then(
              function (v) {
                return { ok: r.ok, body: v };
              },
              function () {
                return { ok: r.ok, body: null };
              },
            );
          })
          .catch(function (e) {
            return { ok: false, body: { error: String(e) } };
          })
          .then(function (outcome) {
            setApplying(false);
            var body = outcome.body || {};
            // 本地开发装法（local-ahead / local-behind / no-remote）不是失败：
            // 服务端已经给出如实的 note，照它显示即可，别把红字糊到用户脸上。
            var localOnly =
              body.code === "local-ahead" ||
              body.code === "local-behind" ||
              body.code === "no-remote";
            if (outcome.ok) {
              setResult({ kind: localOnly ? "info" : "done", text: body.note || t("noticeDone") });
            } else {
              setResult({
                kind: "blocked",
                text: String(body.error || body.code || "HTTP error").slice(0, 200),
              });
            }
          });
      };

      var children = [
        React.createElement("div", { key: "title", style: S.noticeTitle }, t("noticeTitle")),
        React.createElement(
          "div",
          { key: "meta", style: S.noticeMeta },
          t("noticeMeta") + " " + String(data.local || "—") + " → " + latest,
        ),
      ];
      if (notes.length > 0) {
        children.push(
          React.createElement(
            "div",
            { key: "notes", style: S.noticeNotes },
            notes.map(function (line, index) {
              return React.createElement("div", { key: "n" + index, style: S.noteLine }, line);
            }),
          ),
        );
      }
      if (result) {
        // done / info 都是「正常结论」，只有 blocked（真的出错了）才用红字。
        children.push(
          React.createElement(
            "div",
            {
              key: "result",
              style: result.kind === "blocked" ? S.error : S.noticeMeta,
              "data-kind": result.kind,
            },
            result.text,
          ),
        );
      }
      children.push(
        React.createElement(
          "div",
          { key: "actions", style: S.noticeActions },
          React.createElement(
            "button",
            { type: "button", style: S.linkBtn, onClick: onLater },
            t("noticeLater"),
          ),
          React.createElement(
            "button",
            { type: "button", style: S.primaryBtn, disabled: applying, onClick: onUpdate },
            applying ? t("noticeUpdating") : t("noticeUpdate"),
          ),
        ),
      );

      return React.createElement(
        "div",
        {
          style: S.noticeLayer,
          "data-dsh-plugin": "dsh-pal-channel",
          "data-dsh-surface": "update-notice",
        },
        React.createElement(
          "div",
          { style: S.noticeCard, role: "dialog", "aria-modal": "true" },
          children,
        ),
      );
    }

    function ChannelsPanel() {
      var statusState = React.useState({ phase: "loading", data: null });
      var status = statusState[0];
      var setStatus = statusState[1];
      var updateState = React.useState({ phase: "idle", data: null });
      var update = updateState[0];
      var setUpdate = updateState[1];
      var busyState = React.useState("");
      var busy = busyState[0];
      var setBusy = busyState[1];
      var msgState = React.useState("");
      var message = msgState[0];
      var setMessage = msgState[1];
      // 更新是两步：第一次点变成「确认更新」，第二次点才真正执行。
      // 不用 window.confirm —— DSH 桌面壳里原生弹窗行为不可靠，两步按钮更稳。
      var confirmState = React.useState(false);
      var confirming = confirmState[0];
      var setConfirming = confirmState[1];
      var applyingState = React.useState(false);
      var applying = applyingState[0];
      var setApplying = applyingState[1];
      // 每条路径各自一个「怎么办」：记录当前展开的是哪一条，不共用一个按钮。
      var expandedState = React.useState("");
      var expanded = expandedState[0];
      var setExpanded = expandedState[1];      // ---- 樱花节点区块 ----
      // 声明必须放在面板最顶部：下面 readOverview 的 tick（20 秒轮询）里会读它，
      // 若声明在 tick 之后，var 提升会让 tick 拿到 undefined，
      // 面板一刷新就抛 "setNodes is not a function"（2026-11-28 实测踩到）。
      var nodesState = React.useState({ phase: "idle", data: null, error: "" });
      var nodes = nodesState[0];
      var setNodes = nodesState[1];
      var nodeBusyState = React.useState("");
      var nodeBusy = nodeBusyState[0];
      var setNodeBusy = nodeBusyState[1];
      var nodeMsgState = React.useState("");
      var nodeMsg = nodeMsgState[0];
      var setNodeMsg = nodeMsgState[1];
      // 迁移会中断手机连接，两步确认；0 表示没有待确认的节点。
      var nodeConfirmState = React.useState(0);
      var nodeConfirm = nodeConfirmState[0];
      var setNodeConfirm = nodeConfirmState[1];
      var loadNodes = function () {
        setNodes(function (prev) {
          return { phase: prev.data ? prev.phase : "loading", data: prev.data, error: "" };
        });
        readNodes().then(function (result) {
          if (result.ok && result.body && result.body.ok) {
            setNodes({ phase: "ready", data: result.body, error: "" });
          } else {
            var reason =
              (result.body && (result.body.error || result.body.code)) || "HTTP " + result.status;
            setNodes({ phase: "failed", data: null, error: String(reason).slice(0, 160) });
          }
        });
      };

      // 自定义 HTTPS 入口的输入框与保存态（用它代替 Sakura 的用户）。
      var customInputState = React.useState("");
      var customInput = customInputState[0];
      var setCustomInput = customInputState[1];
      var customBusyState = React.useState(false);
      var customBusy = customBusyState[0];
      var setCustomBusy = customBusyState[1];
      var customMsgState = React.useState("");
      var customMsg = customMsgState[0];
      var setCustomMsg = customMsgState[1];

      var reload = function () {
        return readOverview().then(function (data) {
          setStatus({ phase: data ? "ok" : "unavailable", data: data });
        });
      };

      React.useEffect(function () {
        var alive = true;
        var tick = function () {
          readOverview().then(function (data) {
            if (alive) setStatus({ phase: data ? "ok" : "unavailable", data: data });
          });
          // 节点数据跟通道总览同频刷新：两边分头轮询会出现
          // 「通道说已迁到新节点、节点列表还标着旧节点」的矛盾画面。
          readNodes().then(function (result) {
            if (!alive) return;
            if (result.ok && result.body && result.body.ok) {
              setNodes({ phase: "ready", data: result.body, error: "" });
            }
          });
        };
        tick();
        var timer = setInterval(tick, 20000);
        return function () {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      var data = status.data;
      var channels = (data && data.channels) || [];
      var checks = (data && data.checks) || {};
      var ipv6 = checks.ipv6 || { count: 0, addresses: [] };
      var gateway = checks.gateway || { running: false };
      var direct = checks.direct || { enabled: false, ipv6: false, lan: false };

      var onToggleDirect = function (kind, next) {
        if (busy) return;
        var payload = {
          ipv6: kind === "ipv6" ? next : direct.ipv6 === true,
          lan: kind === "lan" ? next : direct.lan === true,
        };
        setBusy(kind);
        setMessage(t("working"));
        requestDirect(payload).then(function (result) {
          setBusy("");
          if (result.ok) {
            var note = result.body && (result.body.note || result.body.next);
            setMessage(typeof note === "string" ? note : "");
            reload();
          } else {
            var reason =
              (result.body && (result.body.error || result.body.reason)) ||
              "HTTP " + result.status;
            setMessage(t("failed") + "：" + String(reason).slice(0, 160));
          }
        });
      };

      var onSwitchChannel = function (target) {
        if (busy) return;
        setBusy(target);
        setMessage(t("switching"));
        requestSwitch(target).then(function (result) {
          setBusy("");
          if (result.ok) {
            setMessage(t("switched"));
            reload();
          } else {
            var reason =
              (result.body && (result.body.error || result.body.reason)) ||
              "HTTP " + result.status;
            setMessage(t("failed") + "：" + String(reason).slice(0, 160));
          }
        });
      };

      var onSaveCustom = function (raw) {
        if (customBusy) return;
        var value = String(raw == null ? customInput : raw).trim();
        // 客户端先做一次粗校验，把明显错的挡在本地；服务端还会再严格校验一次。
        if (value !== "" && !/^https:\/\/[^\s/]+/i.test(value)) {
          setCustomMsg(t("customInvalid"));
          return;
        }
        setCustomBusy(true);
        setCustomMsg(t("customSaving"));
        requestCustomOrigin(value === "" ? null : value).then(function (result) {
          setCustomBusy(false);
          if (result.ok) {
            var note = result.body && result.body.note;
            setCustomMsg(typeof note === "string" && note ? note : t("customSaved"));
            if (value === "") setCustomInput("");
            reload();
          } else {
            var reason =
              (result.body && (result.body.error || result.body.code)) || "HTTP " + result.status;
            setCustomMsg(t("failed") + "：" + String(reason).slice(0, 160));
          }
        });
      };

      var onCheckUpdate = function () {
        if (update.phase === "checking") return;
        if (confirming) setConfirming(false);
        setUpdate({ phase: "checking", data: update.data });
        requestUpdateCheck().then(function (result) {
          setUpdate({ phase: result.ok ? "done" : "failed", data: result.body });
        });
      };

      var onApplyUpdate = function () {
        if (applying) return;
        if (!confirming) {
          setConfirming(true);
          return;
        }
        setConfirming(false);
        setApplying(true);
        var previous = update.data;
        setUpdate({ phase: "applying", data: previous });
        requestUpdateApply().then(function (result) {
          setApplying(false);
          setUpdate({
            phase: result.ok ? "applied" : "blocked",
            data: previous,
            result: result.body || { error: "HTTP " + result.status },
          });
        });
      };




      var onRefreshNodes = function () {
        if (nodeBusy !== "") return;
        setNodeBusy("probe");
        setNodeMsg("");
        refreshNodes().then(function (result) {
          setNodeBusy("");
          if (result.ok && result.body && result.body.ok) {
            setNodes({ phase: "ready", data: result.body, error: "" });
          } else {
            var reason =
              (result.body && (result.body.error || result.body.code)) || "HTTP " + result.status;
            setNodeMsg(t("nodesSwitchFailed") + "：" + String(reason).slice(0, 160));
          }
        });
      };

      var onSwitchNode = function (nodeId) {
        if (nodeBusy !== "") return;
        // 迁移会中断手机连接，必须二次确认 —— 和插件里其它写操作保持一致。
        if (nodeConfirm !== nodeId) {
          setNodeConfirm(nodeId);
          return;
        }
        setNodeConfirm(0);
        setNodeBusy("switch");
        setNodeMsg("");
        switchNodes(nodeId).then(function (result) {
          setNodeBusy("");
          if (result.ok && result.body && result.body.ok) {
            setNodeMsg((result.body.note && String(result.body.note)) || t("nodesSwitched"));
            // 迁移后立即重读：当前节点标记要跟着变，否则用户以为没切成功。
            loadNodes();
          } else {
            var reason =
              (result.body && (result.body.error || result.body.code)) || "HTTP " + result.status;
            setNodeMsg(t("nodesSwitchFailed") + "：" + String(reason).slice(0, 160));
          }
        });
      };



      var rows = [];
      // 「怎么办」与「配置说明」共用同一套步骤渲染，避免两处排版分叉。
      var renderSteps = function (block) {
        var children = [React.createElement("div", { key: "t", style: S.helpTitle }, block.title)];
        (block.steps || []).forEach(function (step, stepIndex) {
          children.push(
            React.createElement(
              "div",
              { key: "s" + stepIndex, style: S.helpStep },
              stepIndex + 1 + ". " + step,
            ),
          );
        });
        return children;
      };

      /**
       * 渲染节点区块。独立函数而非内联，是因为它要读多个状态
       * （nodes / nodeBusy / nodeMsg / nodeConfirm），内联会让 items 那一段难以阅读。
       */
      /**
       * 数据年龄。用户必须能判断「这个延迟还作不作数」，
       * 所以探测时间要显眼，过期(>10分钟)要标出来。
       */
      var nodeAgeText = function (at) {
        if (!at) return "";
        var minutes = Math.floor((Date.now() - at) / 60000);
        if (minutes < 1) return t("nodesAgeJustNow");
        if (minutes > 10) return t("nodesAgeStale") + " " + minutes + t("nodesAgeMinutes");
        return minutes + t("nodesAgeMinutes");
      };

      // 固定列宽，保证每条不换行。列顺序与表头一一对应。
      var NODE_GRID = "132px 46px 54px 46px 62px 62px 62px 1fr";

      var renderNodes = function () {
        var children = [
          React.createElement("div", { key: "n-title", style: S.helpTitle }, t("nodesTitle")),
          React.createElement("div", { key: "n-hint", style: S.helpStep }, t("nodesHint")),
        ];

        var data = nodes.data;
        var anchors = data && data.anchors;

        // ---- 状态条：探测时间 + 基准值 ----
        var statusParts = [];
        if (data && data.at) {
          // 秒级新鲜度直接写「刚刚」，超过一分钟才带数字，读起来更短。
          var age = Math.floor((Date.now() - data.at) / 60000);
          statusParts.push(
            age < 1 ? t("nodesProbeJustNow") : t("nodesProbePrefix") + " " + age + t("nodesAgeMinutes"),
          );
        }
        if (anchors) {
          var basis = [t("nodesTelecom"), t("nodesUnicom"), t("nodesMobile")]
            .map(function (label, index) {
              var key = ["telecom", "unicom", "mobile"][index];
              var value = anchors[key];
              return label + " " + (value === null || value === undefined ? "—" : value + "ms");
            })
            .join(" / ");
          statusParts.push(t("nodesBasis") + " " + basis);
        }
        if (data && data.service) {
          var service = data.service;
          statusParts.push(
            t("nodesService") + " " + (service.ok ? service.latency + "ms" : t("nodesServiceBad")),
          );
        }
        if (statusParts.length > 0) {
          children.push(
            React.createElement(
              "div",
              { key: "n-status", style: S.nodeStatusBar },
              statusParts.join("  ·  "),
            ),
          );
        }

        if (nodes.phase === "loading" && !data) {
          children.push(React.createElement("div", { key: "n-load", style: S.meta }, t("nodesLoading")));
        } else if (nodes.phase === "failed") {
          children.push(React.createElement("div", { key: "n-fail", style: S.meta }, nodes.error));
        } else if (data && data.configured === false) {
          children.push(React.createElement("div", { key: "n-none", style: S.meta }, t("nodesNotConfigured")));
        } else if (data && data.nodes && data.nodes.length > 0) {
          var currentId = data.current && typeof data.current.nodeId === "number" ? data.current.nodeId : null;
          var recommendedId = data.recommended && typeof data.recommended.id === "number" ? data.recommended.id : null;

          // ---- 表头 ----
          children.push(
            React.createElement(
              "div",
              { key: "n-head", style: Object.assign({}, S.nodeGrid, S.nodeGridHead) },
              React.createElement("span", null, t("nodesColNode")),
              React.createElement("span", null, t("nodesColCarrier")),
              React.createElement("span", { style: { textAlign: "right" } }, t("nodesColControl")),
              React.createElement("span", { style: { textAlign: "right" } }, t("nodesColLoad")),
              // 三家各占一列并各自标名：跨列写一个「三网推算」会让用户对不上号。
              React.createElement("span", { style: { textAlign: "right" } }, t("nodesTelecom")),
              React.createElement("span", { style: { textAlign: "right" } }, t("nodesUnicom")),
              React.createElement("span", { style: { textAlign: "right" } }, t("nodesMobile")),
              React.createElement("span", null, ""),
            ),
          );

          data.nodes.forEach(function (node) {
            var isCurrent = currentId !== null && node.id === currentId;
            var isRecommended = recommendedId !== null && node.id === recommendedId;
            var carrierLabel =
              node.operator === "multi"
                ? t("nodesMulti")
                : node.operator === "unicom"
                  ? t("nodesUnicom")
                  : node.operator === "telecom"
                    ? t("nodesTelecom")
                    : node.operator === "mobile"
                      ? t("nodesMobile")
                      : t("nodesUnknownCarrier");

            // 三网单元格：值 + 跨网标记(*)。同网绿色，跨网灰色。
            var latencyCell = function (label, value, confidence) {
              if (value === null || value === undefined) {
                return React.createElement("span", { key: label, style: S.nodeLatencyMuted }, "—");
              }
              var cross = confidence === "poor";
              return React.createElement(
                "span",
                {
                  key: label,
                  style: cross ? S.nodeLatencyCross : S.nodeLatencyGood,
                  title: label + (cross ? " " + t("nodesCross") : ""),
                },
                value + (cross ? "*" : ""),
              );
            };

            // 操作列：当前节点显示标记，其余显示切换按钮。
            var action = isCurrent
              ? React.createElement("span", { key: "cur", style: S.nodeBadgeCurrent }, t("nodesCurrent"))
              : node.ok
                ? React.createElement(
                    "button",
                    {
                      key: "switch",
                      type: "button",
                      style: S.nodeSwitchBtn,
                      disabled: nodeBusy !== "",
                      onClick: function () {
                        onSwitchNode(node.id);
                      },
                    },
                    nodeConfirm === node.id ? t("nodesSwitchConfirm") : t("nodesSwitch"),
                  )
                : null;

            children.push(
              React.createElement(
                "div",
                {
                  key: "n-row-" + node.id,
                  style: Object.assign({}, S.nodeGrid, isCurrent ? S.nodeGridCurrent : null),
                },
                React.createElement(
                  "span",
                  { style: S.nodeName, title: node.name },
                  node.name,
                  isRecommended && !isCurrent
                    ? React.createElement("span", { style: S.nodeBadgeBest }, t("nodesRecommended"))
                    : null,
                ),
                React.createElement(
                  "span",
                  { style: node.operator === "multi" ? S.nodeCarrierMulti : S.nodeCarrierSingle },
                  carrierLabel,
                ),
                React.createElement(
                  "span",
                  { style: node.control === null ? Object.assign({}, S.nodeNum, S.nodeLatencyCross) : S.nodeNum },
                  node.control === null ? t("nodesUnreachable") : node.control + "ms",
                ),
                React.createElement(
                  "span",
                  { style: S.nodeNum },
                  node.load === null || node.load === undefined ? "—" : node.load + "%",
                ),
                latencyCell(t("nodesTelecom"), node.estimated && node.estimated.telecom, node.estimated && node.estimated.confidence.telecom),
                latencyCell(t("nodesUnicom"), node.estimated && node.estimated.unicom, node.estimated && node.estimated.confidence.unicom),
                latencyCell(t("nodesMobile"), node.estimated && node.estimated.mobile, node.estimated && node.estimated.confidence.mobile),
                React.createElement("span", { style: { textAlign: "right" } }, action),
              ),
            );
          });
        } else {
          children.push(React.createElement("div", { key: "n-empty", style: S.meta }, t("nodesEmpty")));
        }

        var footer = [
          React.createElement(
            "button",
            {
              key: "n-refresh",
              type: "button",
              style: Object.assign({}, S.btn, { marginTop: "8px" }),
              disabled: nodeBusy !== "",
              onClick: onRefreshNodes,
            },
            nodeBusy === "probe" ? t("nodesRefreshing") : t("nodesRefresh"),
          ),
        ];
        if (nodeMsg) {
          footer.push(React.createElement("div", { key: "n-msg", style: S.meta }, nodeMsg));
        }
        children.push(React.createElement("div", { key: "n-foot" }, footer));

        return React.createElement(
          "div",
          { key: "nodes", style: Object.assign({}, S.helpBox, { marginTop: "8px" }) },
          // 内容区独立横滑：容器再窄也不会把「切换」按钮顶出边框。
          // 竖滑交给外层已有的滚动容器，这里只管横向。
          React.createElement(
            "div",
            { key: "scroll", style: { overflowX: "auto", overflowY: "hidden", paddingBottom: "2px" } },
            children,
          ),
        );
      };

      if (status.phase === "loading") {
        rows.push(
          React.createElement("div", { key: "loading", style: S.meta }, t("channelsLoading")),
        );
      } else if (status.phase === "unavailable") {
        rows.push(
          React.createElement("div", { key: "nan", style: S.meta }, t("channelsUnavailable")),
        );
      } else {
        // 公网隧道那一组单独收集，最后整体套一个框；其余通道直接进 rows。
        var tunnelRows = [];
        channels.forEach(function (ch, index) {
          var inTunnelGroup = ch.group === "public" && ch.id !== "custom";
          var items = [
            React.createElement(
              "div",
              { key: "head", style: S.rowHead },
              React.createElement(
                "span",
                null,
                React.createElement(
                  "span",
                  { style: { color: PHASE_COLOR[ch.phase] || "#8b949e" } },
                  "● ",
                ),
                React.createElement("span", { style: S.rowName }, ch.name),
                // 国内 frp 的免费流量要每天签到；点这里直接去官方签到页。
                ch.notice
                  ? React.createElement(
                      "a",
                      {
                        key: "notice",
                        href: ch.notice.url,
                        target: "_blank",
                        rel: "noreferrer noopener",
                        style: S.noticeBadge,
                        title: ch.notice.title,
                      },
                      ch.notice.text,
                    )
                  : null,
              ),
              React.createElement("span", { style: S.phase }, t(PHASE_KEY[ch.phase] || ch.phase)),
            ),
          ];
          if (ch.origin) {
            items.push(React.createElement("div", { key: "origin", style: S.url }, ch.origin));
          }
          if (ch.detail) {
            items.push(React.createElement("div", { key: "detail", style: S.url }, ch.detail));
          }

          // ---- 线路节点（仅国内 frp 隧道有「节点」这个概念）----
          // 为什么放在卡片正文里而不是另开一页：用户要回答的是
          // 「这条通道现在走哪个节点、能不能换个更好的」，它属于这条通道的属性。
          if (ch.id === "domestic") {
            items.push(renderNodes());
          }
          // 每条路径各自一个「怎么办」按钮：哪条出问题就点哪条，不搞全局面板一个。
          if (ch.help) {
            var helpKey = ch.id + ":help";
            var helpOpen = expanded === helpKey;
            items.push(
              React.createElement(
                "button",
                {
                  key: "help-toggle",
                  type: "button",
                  style: Object.assign({}, S.btn, { marginLeft: "8px" }),
                  onClick: function () {
                    setExpanded(helpOpen ? "" : helpKey);
                  },
                },
                helpOpen ? t("hideHelp") : t("showHelp"),
              ),
            );
            if (helpOpen) {
              items.push(React.createElement("div", { key: "help-body", style: S.helpBox }, renderSteps(ch.help)));
            }
          }
          // 每条路径各自一个「配置说明」：从零装到能用的步骤，正常状态下也能看。
          // 和「怎么办」分开：前者是正向流程，后者是故障排查，混在一起会让人更懵。
          if (ch.install) {
            var setupKey = ch.id + ":install";
            var setupOpen = expanded === setupKey;
            items.push(
              React.createElement(
                "button",
                {
                  key: "setup-toggle",
                  type: "button",
                  style: Object.assign({}, S.btn, { marginLeft: "8px" }),
                  onClick: function () {
                    setExpanded(setupOpen ? "" : setupKey);
                  },
                },
                setupOpen ? t("hideHelp") : t("showSetup"),
              ),
            );
            if (setupOpen) {
              var setupChildren = renderSteps(ch.install);
              if (ch.install.docUrl) {
                setupChildren.push(
                  React.createElement(
                    "a",
                    {
                      key: "doc",
                      href: ch.install.docUrl,
                      target: "_blank",
                      rel: "noreferrer noopener",
                      style: S.docLink,
                    },
                    t("openDoc") + " ↗",
                  ),
                );
              }
              items.push(React.createElement("div", { key: "setup-body", style: S.helpBox }, setupChildren));
            }
          }
          if (ch.id === "ipv6" || ch.id === "lan") {
            var on = direct[ch.id] === true;
            items.push(
              React.createElement(
                "button",
                {
                  key: "toggle",
                  type: "button",
                  disabled: busy === ch.id,
                  style: S.btn,
                  onClick: function () {
                    onToggleDirect(ch.id, !on);
                  },
                },
                busy === ch.id ? t("working") : on ? t("turnOff") : t("turnOn"),
              ),
            );
          }
          // 自定义 HTTPS 入口：给一个输入框让用户填自己的域名，填了就直接用他给的地址。
          if (ch.id === "custom") {
            items.push(
              React.createElement("input", {
                key: "custom-input",
                type: "url",
                value: customInput,
                placeholder: ch.origin || t("customPlaceholder"),
                style: S.input,
                spellCheck: false,
                onChange: function (event) {
                  setCustomInput(event && event.target ? event.target.value : "");
                },
              }),
            );
            items.push(
              React.createElement(
                "div",
                { key: "custom-actions", style: S.inputRow },
                React.createElement(
                  "button",
                  {
                    type: "button",
                    disabled: customBusy,
                    style: S.primaryBtn,
                    onClick: function () {
                      onSaveCustom();
                    },
                  },
                  customBusy ? t("customSaving") : t("customSave"),
                ),
                ch.origin
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        disabled: customBusy,
                        style: S.linkBtn,
                        // 「清除」= 清空输入框并让服务端删掉 customOrigin，回到 publicOrigin。
                        onClick: function () {
                          setCustomInput("");
                          onSaveCustom("");
                        },
                      },
                      t("customClear"),
                    )
                  : null,
              ),
            );
            if (customMsg) {
              items.push(React.createElement("div", { key: "custom-msg", style: S.meta }, customMsg));
            }
          }
          // 隧道通道的切换本来在另一个区块；合并后直接放在列表行里，
          // 用户在同一屏就能"看见 + 操作"，不用在两个设置页之间来回跳。
          // 自定义入口不给切换按钮：它不是插件提供的通道，只是换了发布地址。
          if (ch.group === "public" && ch.id !== "custom" && ch.configured === true && ch.phase !== "current") {
            items.push(
              React.createElement(
                "button",
                {
                  key: "switch-channel",
                  type: "button",
                  disabled: busy === ch.id,
                  style: S.btn,
                  onClick: function () {
                    onSwitchChannel(ch.id);
                  },
                },
                busy === ch.id ? t("switching") : t("switchTo"),
              ),
            );
          }
          var rowNode = React.createElement(
            "div",
            { key: ch.id || index, style: inTunnelGroup ? S.rowBoxInGroup : S.rowBox },
            items,
          );
          if (inTunnelGroup) tunnelRows.push(rowNode);
          else rows.push(rowNode);
        });

        // 两条隧道（国内 frp / Cloudflare）是**二选一**关系，必须视觉上框在一起，
        // 否则用户会以为它们是两条可以同时开的路。
        // 做法：先把它们从 rows 里摘出来装进一个框，再整体插回列表最前面。
        if (tunnelRows.length > 0) {
          rows.unshift(
            React.createElement(
              "div",
              { key: "tunnel-group", style: S.tunnelGroup },
              [
                React.createElement(
                  "div",
                  { key: "th", style: S.tunnelGroupHead },
                  React.createElement("span", { style: S.tunnelGroupTitle }, t("tunnelGroupTitle")),
                ),
                React.createElement("div", { key: "thi", style: S.tunnelGroupHint }, t("tunnelGroupHint")),
              ].concat(tunnelRows),
            ),
          );
        }
      }

      var updateText = "";
      if (update.phase === "checking") updateText = t("checkingUpdate");
      else if (update.phase === "applying") updateText = t("updating");
      else if (update.phase === "done" && update.data) {
        updateText = update.data.updateAvailable
          ? t("updateAvailable") + "：" + String(update.data.latest || "")
          : t("updateLatest");
      } else if (update.phase === "applied") {
        // 本地开发装法（local-ahead/local-behind/no-remote）不是「没有变化」也不是「已更新」，
        // 要说清它是哪一种，否则用户会以为更新功能坏了。
        var appliedCode = update.result && update.result.code;
        var appliedNote = update.result && update.result.note;
        var isLocalOnly =
          appliedCode === "local-ahead" ||
          appliedCode === "local-behind" ||
          appliedCode === "no-remote";
        if (isLocalOnly && appliedNote) updateText = String(appliedNote);
        else updateText = update.result && update.result.changed === false ? t("updateNoChange") : t("updateDone");
      } else if (update.phase === "blocked") {
        var blockedReason = (update.result && (update.result.error || update.result.code)) || "";
        updateText =
          t("updateCancelled") + (blockedReason ? "：" + String(blockedReason).slice(0, 180) : "");
      } else if (update.phase === "failed") updateText = t("updateFailed");

      var notes = update.data && Array.isArray(update.data.notes) ? update.data.notes : [];
      var canUpdate =
        update.phase === "done" && update.data && update.data.updateAvailable === true;
      var updateAction =
        canUpdate || confirming
          ? React.createElement(
              "div",
              { key: "ua", style: { marginTop: "6px" } },
              React.createElement(
                "button",
                {
                  type: "button",
                  disabled: applying,
                  style: S.btn,
                  onClick: onApplyUpdate,
                },
                applying ? t("updating") : confirming ? t("confirmUpdate") : t("updateNow"),
              ),
            )
          : null;

      return React.createElement(
        "div",
        {
          style: S.box,
          "data-dsh-plugin": "dsh-pal-channel",
          "data-dsh-surface": "settings-modal",
        },
        [
          React.createElement("p", { key: "hint", style: S.hint }, t("channelsHint")),
          React.createElement("div", { key: "rows" }, rows),
          React.createElement(
            "div",
            { key: "version", style: S.sectionTitle },
            t("versionLabel") + " " + String((data && data.pluginVersion) || "—"),
            React.createElement(
              "button",
              {
                type: "button",
                disabled: update.phase === "checking",
                style: Object.assign({}, S.btn, { marginLeft: "10px" }),
                onClick: onCheckUpdate,
              },
              update.phase === "checking" ? t("checkingUpdate") : t("checkUpdate"),
            ),
          ),
          updateText
            ? React.createElement("div", { key: "uv", style: S.meta }, updateText)
            : null,
          updateAction,
          notes.length > 0
            ? React.createElement(
                "div",
                { key: "notes", style: { marginTop: "10px" } },
                React.createElement("div", { style: S.sectionTitle }, t("notesTitle")),
                notes.map(function (line, index) {
                  return React.createElement(
                    "div",
                    { key: "note-" + index, style: S.noteLine },
                    line,
                  );
                }),
              )
            : null,
          React.createElement(
            "div",
            { key: "health", style: S.meta },
            t("ipv6Health") +
              "：" +
              (ipv6.count > 0 ? ipv6.count + " " + t("ipv6Count") : t("ipv6None")) +
              " · " +
              t("gatewayHealth") +
              "：" +
              (gateway.running
                ? t("gatewayRunning")
                : checks.installed
                  ? t("gatewayStopped")
                  : t("gatewayMissing")),
          ),
          message
            ? React.createElement("div", { key: "msg", style: S.message }, message)
            : null,
          React.createElement("div", { key: "dh", style: S.meta }, t("directToggleHint")),
        ],
      );
    }

    /** 把浏览器半的失败落到 host 日志，避免再次静默消失。 */
    function reportFailure(stage, error) {
      var detail = String((error && (error.stack || error.message)) || error).slice(0, 600);
      try {
        fetch("/api/pal-channel/client-log", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ stage: stage, detail: detail }),
        }).catch(function () {});
      } catch (e) {
        /* 忽略 */
      }
      try {
        console.error("[pal-channel] " + stage, error);
      } catch (e) {
        /* 忽略 */
      }
    }

    function apply(ctx) {
      try {
        var slots =
          ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : undefined);
        if (!slots || typeof slots.register !== "function") {
          reportFailure("slots-unavailable", "ctx.slots 不可用");
          return;
        }

        var bound = t;
        try {
          if (ctx.locale && typeof ctx.locale.register === "function") {
            ctx.effect(function () {
              return ctx.locale.register(NS, { zh: zh, en: en });
            }, "pal-channel: dicts");
            if (typeof ctx.locale.bind === "function") bound = ctx.locale.bind(NS);
            setT(bound);
          }
        } catch (error) {
          reportFailure("locale", error);
        }

        // 关键：必须包在 slots.inject 里。workbuddy 注释原话：
        // 「注册一个还没声明的槽会直接抛错、整个纤维失败（面板就静默消失了）」。
        //
        // 只注册**一个** settings.section。早先拆成「公网入口」与「连接通道总览」两块，
        // 结果是设置左侧导航多出一个重复入口 —— 两个区块讲的是同一件事（这台电脑有
        // 哪几条路），用户得点两遍才看得到全貌。现在合并：总览列表里直接带隧道切换。
        ctx.effect(function () {
          var disposeSlot = slots.inject("settings.section", function () {
            return slots.register(
              {
                name: "settings.section",
                id: "pal-channel",
                order: 72,
                label: function () {
                  return bound("channelsNav");
                },
                locale: NS,
              },
              ChannelsPanel,
            );
          });
          return function () {
            disposeSlot();
          };
        }, "pal-channel.panel");

        // 更新提醒挂 shell.overlay：覆盖在对话之上，用户不点掉就一直可见。
        // 槽位在老 cohort 里可能不存在，注入失败只少一个提醒，绝不能影响设置面板。
        try {
          ctx.effect(function () {
            var disposeSlot = slots.inject("shell.overlay", function () {
              return slots.register(
                {
                  name: "shell.overlay",
                  id: "pal-channel-update-notice",
                  order: 20,
                  registrant: "dsh-pal-channel",
                  locale: NS,
                },
                UpdateNotice,
              );
            });
            return function () {
              disposeSlot();
            };
          }, "pal-channel.update-notice");
        } catch (error) {
          reportFailure("update-notice", error);
        }
      } catch (error) {
        reportFailure("apply", error);
      }
    }

    exports.name = "pal-channel-client";
    exports.apply = apply;
    exports.inject = ["slots", "locale"];
    exports.ChannelsPanel = ChannelsPanel;
    exports.UpdateNotice = UpdateNotice;
    return module.exports;
  },
});
