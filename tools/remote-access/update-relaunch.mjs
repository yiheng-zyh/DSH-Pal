/**
 * 更新后的重启器：等旧进程真的退出，再把新进程拉起来。
 *
 * ── 为什么不能"自己重启自己" ──
 * 网关先要释放 18772 端口，新进程才能 listen。如果替换完文件就立刻拉起，
 * 新进程会撞上 `EADDRINUSE` 直接退出 —— 而 watchdog 每 5 分钟才来一次，
 * 用户会看到"手机连不上"长达几分钟。所以必须**先确认旧 PID 消失**。
 *
 * ── 为什么用 wscript 而不是直接 spawn node ──
 * 项目红线：任何后台程序都不许出现控制台窗口（包括一闪而过的）。
 * `run-autostart-hidden.vbs` 用 `sh.Run(cmd, 0, False)`（SW_HIDE，建都不建），
 * 是唯一不闪的方式；直接 `spawn('node', ...)` 在部分环境下会带出 conhost。
 *
 * 用法（由 update-service 通过 restarter 自动以 detached 方式启动）：
 *   node update-relaunch.mjs <旧PID> [端口]
 *
 * 退出码：0 = 已发出拉起指令 / 已有实例在听；1 = 放弃（旧进程没退出）。
 *
 * @module remote-access/update-relaunch
 */
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const oldPid = Number.parseInt(process.argv[2] ?? '', 10);
const port = Number.parseInt(process.argv[3] ?? '18772', 10) || 18772;
const MAX_WAIT_MS = 90 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 进程还在吗（对自身 PID 恒为 true，这里只用于别人）。 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 端口已经有人在听 = 已经有实例起来了（watchdog 抢先 / systemd 已重启）。 */
function listening(portNumber) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: portNumber });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1500, () => finish(false));
  });
}

async function launch() {
  const vbs = path.join(here, 'run-autostart-hidden.vbs');
  const runner = path.join(here, 'run.mjs');
  const wscript = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'wscript.exe');

  if (process.platform === 'win32') {
    try {
      await fs.access(vbs);
      await fs.access(wscript);
      // detached + stdio ignore：不继承父进程句柄，父进程退出后它继续跑。
      spawn(wscript, [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return { ok: true, via: 'wscript' };
    } catch {
      // 没有启动器（比如只有 run.mjs 的极简装法）：直接起 node。
    }
  }

  // Linux/systemd：单元是 Restart=always，进程退出后 5 秒会自己回来；
  // 再 spawn 一个会撞端口，所以只在"端口没人听"时才兜底拉起。
  if (process.platform !== 'win32' && process.env.INVOCATION_ID) return { ok: true, via: 'systemd' };

  try {
    await fs.access(runner);
    spawn(process.execPath, [runner], {
      cwd: here,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, PAL_RELAUNCHED: '1' },
    }).unref();
    return { ok: true, via: 'node' };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

async function main() {
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    if (!Number.isFinite(oldPid) || oldPid <= 0 || !alive(oldPid)) break;
    await sleep(300);
  }
  if (Number.isFinite(oldPid) && oldPid > 0 && alive(oldPid)) {
    // 旧进程没退出：不杀它（可能是用户正在用），也不拉起（会撞端口）。
    process.exit(1);
  }
  // 端口可能已被 watchdog 或 systemd 抢先拉起：那就别再起第二个。
  for (let i = 0; i < 10; i += 1) {
    if (await listening(port)) process.exit(0);
    await sleep(500);
  }
  const result = await launch();
  process.exit(result.ok ? 0 : 1);
}

void main();
