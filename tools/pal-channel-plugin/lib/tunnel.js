/**
 * 隧道进程联动 —— 切换通道时同步启停「另一套」隧道。
 *
 * 为什么需要这个模块（2026-11-04 用户实测发现的问题）：
 *
 * 本机同时存在**两套彼此独立**的公网隧道：
 *
 *   a) `tools/remote-access`  —— 自建：run.mjs 网关（绑 18772）+ Sakura frpc。
 *      这是 DSH Pal App 一直用的那条，固定域名 <你的-frp-域名>:<端口>。
 *   b) `@linxin666/dsh-remote-web-ui` —— 插件自带：切到 autoTunnel=true 时
 *      由它启动 cloudflared，域名是 trycloudflare 的临时地址。
 *
 * 切换插件只改 (b) 的配置，**不会**停掉 (a)。结果是用户切到 Cloudflare 之后，
 * frpc 仍在后台传数据（任务管理器里能看到上传带宽来自 frpc），
 * 看起来就像「切了没用」。
 *
 * 本模块负责：
 *   切到 CLOUDFLARE  → 停掉 run.mjs 与 frpc（省带宽、避免两条路同时占上行）
 *   切到 DOMESTIC    → 通过既有托管入口把 run.mjs + frpc 重新拉起来
 *
 * 边界与安全：
 *   - 只操作**我们能识别为自己启动的**进程（按可执行文件名 / 命令行特征匹配），
 *     绝不按 PID 乱杀。
 *   - 拉起一律走**既有托管入口**，不自己 spawn 前台进程：
 *       Windows：计划任务 `DSH-Pal-Remote-Access`（内部用 wscript 隐藏窗口）
 *       Linux  ：systemd 单元（user 优先，退到 system）
 *     用户有「不许弹任何控制台窗口」的硬性要求（R-13）。
 *   - 任何一步失败都**不抛**给上层去回滚配置：配置本身是对的，
 *     只是进程没停干净；如实返回 detail 让界面显示即可。
 *
 * 【2026-11-26 NAS 移植】
 * 原实现整体写死 Windows：PowerShell 的 `Get-CimInstance Win32_Process` 查进程、
 * `schtasks.exe /run` 拉栈。在 Linux 上这两步都直接失败，导致切换通道后
 * 「国内那条永远不会被拉起来」。现按平台分派，Windows 分支逐字保留。
 *
 * @module dsh-pal-channel/tunnel
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const isWindows = process.platform === 'win32';

/** 计划任务名（Windows）／systemd 单元名（Linux）的候选清单。 */
export const STACK_TASK = 'DSH-Pal-Remote-Access';

/**
 * Linux 上承载 remote-access 栈的 systemd 单元候选。
 *
 * 为什么给多个候选而不是写死一个：
 * NAS 上的部署方式可能不同（用户级 unit / 系统级 unit / 只有 cron）。
 * 按顺序试，第一个能用的即止；全都不存在时返回 null，由调用方如实报告
 * 「需要手动启动」，绝不假装拉起来了。
 */
const LINUX_UNITS = [
  { scope: '--user', name: 'dsh-pal-remote-access.service' },
  { scope: '--system', name: 'dsh-pal-remote-access.service' },
];

/**
 * 列出匹配的进程 PID。
 *
 * @param {string} pattern 用于 pgrep -f 的正则（Linux）
 */
async function findPidsLinux(pattern) {
  try {
    const { stdout } = await run('pgrep', ['-f', pattern], { timeout: 10000 });
    return String(stdout)
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((value) => Number.isInteger(value) && value > 0);
  } catch {
    // pgrep 没匹配到会以 1 退出 —— 这不是错误，只是"没有"。
    return [];
  }
}

/**
 * 列出匹配的进程 PID（Windows）。
 *
 * 用 PowerShell 的 CIM 查询而不是 `tasklist`：需要按命令行特征匹配 run.mjs，
 * tasklist 拿不到命令行。命令本身在隐藏的 PowerShell 里跑（无窗口）。
 */
async function findPidsWindows(filter) {
  // 注意：filter 本身可能以 `| Where-Object {...}` 结尾，
  // 所以这里只能拼一个空格再接管道，不能加分号（加了会变成 `}; |` 语法错误）。
  const script = `$ErrorActionPreference='SilentlyContinue'; ${filter} | ForEach-Object { $_.ProcessId }`;
  const { stdout } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    { timeout: 20000, windowsHide: true },
  );
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

/**
 * 找 frpc（Sakura 客户端）。按可执行文件名前缀匹配，避免误杀其他 frp。
 *
 * Linux 的正则刻意写得「窄」：只匹配 `.../bin/frpc...` 或 `frpc-<数字>`。
 * 不能只写 `frpc` —— `pgrep -f` 匹配的是整条命令行，执行 pgrep 的父 shell
 * 命令行里本身就带 `frpc` 字样，会被自己命中（假阳性会让切换流程误判
 * 「国内隧道正在跑」）。
 */
function frpcPids() {
  if (isWindows) return findPidsWindows("Get-CimInstance Win32_Process -Filter \"Name LIKE 'frpc%'\"");
  return findPidsLinux('/bin/frpc|frpc-[0-9]');
}

/** 找 run.mjs 网关（node 进程 + 命令行含 remote-access/run.mjs）。 */
function gatewayPids() {
  if (isWindows) {
    return findPidsWindows(
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*remote-access*run.mjs*' }",
    );
  }
  return findPidsLinux('remote-access/run\\.mjs');
}

/**
 * 通过既有托管入口拉起 remote-access 栈。
 *
 * Windows：计划任务（内部 wscript 隐藏窗口）。
 * Linux  ：systemd 单元；都不存在则返回 false 并说明原因。
 *
 * @returns {Promise<{ok:boolean, via:string, detail?:string}>}
 */
async function startStack() {
  if (isWindows) {
    await run('schtasks.exe', ['/run', '/tn', `\\${STACK_TASK}`], {
      timeout: 20000,
      windowsHide: true,
    });
    return { ok: true, via: `schtasks:${STACK_TASK}` };
  }

  // Linux：按候选顺序找能用的 systemd 单元。
  for (const unit of LINUX_UNITS) {
    const args = [unit.scope === '--user' ? '--user' : '--system', 'start', unit.name];
    try {
      await run('systemctl', args, { timeout: 20000 });
      return { ok: true, via: `systemctl ${args.join(' ')}` };
    } catch {
      // 这个候选不可用（单元不存在 / 无权限 / 没有 systemd），试下一个。
      continue;
    }
  }

  // 没有 systemd 单元：如实报告，并给出可复制的启动命令。
  return {
    ok: false,
    via: 'none',
    detail:
      '未找到 systemd 单元。请手动启动：node ' +
      path.join(os.homedir(), 'dsh-pal/remote-access/run.mjs') +
      '（或用你实际的部署路径），或创建 dsh-pal-remote-access.service。',
  };
}

/**
 * 切换后让隧道进程与实际通道一致。
 *
 * ## 2026-11-06 语义修正（用户实测反馈）
 *
 * 早先实现是「切到哪条就停另一条」，但用户实测发现：切到 Cloudflare 后，
 * 国内的 frpc 仍会被 `DSH-Pal-Remote-Access-Watchdog`（每 5 分钟）重新拉起。
 * 于是"停掉"最多维持 5 分钟 —— 表面上是两条都在跑，实际上取决于 watchdog
 * 什么时候跑，属于**凑巧**，不是可依赖的状态。
 *
 * 现在的口径（用户明确要求「固化成持久的，不可以只是凑巧的」）：
 *   **切换只改"公布哪个地址"，本模块不再主动杀任何隧道进程。**
 *
 * 两条隧道真实的存活机制（如实记录，别把它们说成对称的）：
 *   - 国内 frp：由计划任务（Windows）或 systemd（Linux）+ Watchdog 守护 → **持久**，
 *     就算我们杀了它也会被拉回来。
 *   - Cloudflare：cloudflared 是 remote-web-ui 插件的子进程，**完全由该插件的
 *     `tunnelPlanOf()` 决定**：`autoTunnel=true` 时插件自己起它（quick 模式）；
 *     切到 domestic 时配置里 `autoTunnel=false`，插件会主动 `tunnel.stop()` 把它关掉
 *     （见上游 lib/index.js 的 `tunnel.stop()` 调用点）。**这一条不由我们控制。**
 *
 * 所以"两条同时常驻"在当前插件架构下**做不到**：
 * 插件只支持一个 tunnel 模式，切到国内时它必然关掉 cloudflared。
 * 本模块能做的是「不去火上浇油」—— 不再额外杀 frpc / 网关，让国内那条
 * 始终可用（它本来也有 watchdog 兜着）。
 *
 * 为什么不杀也不会冲突（2026-11-06 实测核对）：
 *   - 端口不重叠：网关监听 127.0.0.1:18772，cloudflared 只监听自己的本地端口；
 *   - 目标一致：两条最终都转发到同一个 DSH 端口（网关 → DSH，cloudflared → DSH）；
 *   - 出站独立：各走各的上游，互不干扰。
 *
 * @param channel - 'cloudflare' | 'domestic'
 * @returns 结构化的联动结果，供界面如实展示。
 */
export async function reconcileTunnel(channel) {
  if (channel === 'cloudflare') {
    // 不再杀 frpc / 网关：它们由计划任务与 watchdog 常驻，杀掉只会制造
    // 「5 分钟后被拉回来」的不确定状态。这里只保证 cloudflared 已经由插件拉起。
    const [gateway, frpc] = await Promise.all([gatewayPids(), frpcPids()]);
    const running = gateway.length > 0 || frpc.length > 0;
    return {
      ok: true,
      action: 'kept',
      detail: running
        ? `已改为由 Cloudflare 对外公布。国内隧道保持运行（网关 ${gateway.length} 个、frpc ${frpc.length} 个），已配对设备可继续用原地址。`
        : '已改为由 Cloudflare 对外公布。国内隧道当前未运行。',
    };
  }

  if (channel === 'domestic') {
    // 同样不停 cloudflared：它由插件维持，DSH 在跑它就在。
    // 只确保国内这条是活的（没活起来就通过托管入口拉起）。
    const [gateway, frpc] = await Promise.all([gatewayPids(), frpcPids()]);
    if (gateway.length > 0 && frpc.length > 0) {
      return {
        ok: true,
        action: 'kept',
        detail: '已改为由国内 frp 对外公布。国内隧道本来就在运行，Cloudflare 那条也保持不动。',
      };
    }
    const started = await startStack();
    if (!started.ok) {
      return {
        ok: false,
        action: 'manual',
        detail: `已改为由国内 frp 对外公布，但国内隧道当前未运行且自动拉起失败：${started.detail ?? '未知原因'}`,
      };
    }
    return {
      ok: true,
      action: 'started',
      detail: `已通过 ${started.via} 拉起国内隧道（约 10-20 秒后 frpc 连上）；Cloudflare 那条保持不动。`,
    };
  }

  // 未知通道名：什么都不做，也不谎报成功。
  return { ok: false, action: 'skipped', detail: `unknown channel: ${String(channel)}` };
}

/**
 * 导出的平台探测，供界面/诊断如实展示当前用的是哪套托管入口。
 *
 * @returns {{platform:string,startVia:string,processQuery:string}}
 */
export function tunnelRuntimeInfo() {
  return {
    platform: process.platform,
    startVia: isWindows ? `schtasks:${STACK_TASK}` : 'systemctl dsh-pal-remote-access.service',
    processQuery: isWindows ? 'Get-CimInstance Win32_Process' : 'pgrep -f',
  };
}
