/**
 * 网关自更新的本机命令行入口（双击 `更新网关.cmd` 走的就是这里）。
 *
 * 为什么还要一个 CLI（已经有自动更新了）：
 *   - 自动更新只在"空闲"时动手，用户想立刻装上时得有个手动入口；
 *   - 新版本起不来、但 watchdog 已经把旧版本拉回来时，需要一条明确的回滚命令；
 *   - 远程 SSH（Linux）没有手机 App，也没有面板，只能命令行。
 *
 * 为什么这里不走 HTTP 控制面：控制面要求手机配对 Cookie，而**本机命令行本身
 * 就在这台电脑上**，再用凭据绕一圈只会多一个失败点（Cookie 过期就更新不了）。
 *
 * 用法：
 *   node update-cli.mjs status        看当前版本/有没有新版/上次结果
 *   node update-cli.mjs check         立刻检查一次
 *   node update-cli.mjs apply         立即更新（空闲限制不生效；会自动重启网关）
 *   node update-cli.mjs apply --force 允许在 git 工作区里替换（会弄脏未提交改动，慎用）
 *   node update-cli.mjs rollback      回滚到上一个版本（用于新版起不来）
 *
 * @module remote-access/update-cli
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOL_ROOT, checkForUpdate, readLocalManifest, localVersion } from './update-check.mjs';
import {
  applyFiles,
  downloadToStaging,
  hashFiles,
  planUpdate,
  rollbackPendingUpdate,
  verifyStaging,
} from './update-apply.mjs';
import { dataDir } from './paths.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const directory = dataDir();
const STATE_FILE = path.join(directory, 'update-state.json');
const PENDING_FILE = path.join(directory, 'update-pending.json');

const say = (line = '') => process.stdout.write(`${line}\n`);

/** 端口是否有人在听（判断网关此刻是否在跑）。 */
function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1200, () => finish(false));
  });
}

/** 读 state.json 里网关自报的 pid 与端口（网关每 5 秒写一次）。 */
async function gatewayState() {
  try {
    return JSON.parse(await fs.readFile(path.join(directory, 'state.json'), 'utf8'));
  } catch {
    return null;
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function cmdStatus() {
  const manifest = await readLocalManifest(here);
  const version = await localVersion(here);
  say(`工具目录 : ${here}`);
  say(`本地版本 : ${version ?? '(未知)'}   commit ${manifest?.commit ?? '(无)'}`);
  say(`清单构建 : ${manifest?.builtAt ?? '(无)'}`);
  try {
    const state = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
    say(`上次检查 : ${state.checkedAt ?? '(未检查过)'}   最新 ${state.latest ?? '?'}`);
    say(`状态     : ${state.phase}${state.lastError ? `  错误：${state.lastError}` : ''}`);
    if (state.appliedVersion) say(`已应用   : ${state.appliedVersion}`);
  } catch {
    say('上次检查 : (无记录)');
  }
  try {
    const pending = JSON.parse(await fs.readFile(PENDING_FILE, 'utf8'));
    say(`待确认   : ${pending.version}（新版本还没确认启动成功；重启失败会自动回滚）`);
  } catch {
    // 没有 pending 是正常状态。
  }
  const state = await gatewayState();
  if (state?.pid) say(`网关进程 : pid=${state.pid} ${alive(state.pid) ? '运行中' : '已退出'}`);
}

async function cmdCheck() {
  const result = await checkForUpdate({ dir: here });
  if (!result.ok) {
    say(`检查失败：${result.error}`);
    process.exitCode = 2;
    return;
  }
  say(`本地 ${result.local ?? '?'}  远端 ${result.latest}（${result.source}）`);
  say(result.updateAvailable ? '有新版本可以更新。' : '已是最新。');
}

async function cmdApply(args) {
  const force = args.includes('--force');
  const dryRun = args.includes('--dry-run');

  const check = await checkForUpdate({ dir: here });
  if (!check.ok) {
    say(`检查失败：${check.error}`);
    process.exitCode = 2;
    return;
  }
  if (!check.updateAvailable) {
    say(`已是最新（${check.local}）。`);
    return;
  }

  // git 工作区保护：这里必须显式 --force 才继续，避免把未提交的代码覆盖掉。
  let worktree = null;
  for (let current = here, i = 0; i < 8; i += 1) {
    try { await fs.access(path.join(current, '.git')); worktree = current; break; } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (worktree && !force) {
    say(`拒绝更新：工具目录在 git 工作区里（${worktree}）。`);
    say('自动替换会弄脏/覆盖未提交的改动。确认要覆盖请加 --force。');
    process.exitCode = 3;
    return;
  }

  const manifest = { tool: 'dsh-pal-remote-access', version: check.latest, commit: check.latestCommit, files: check.files };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const stagingDir = path.join(directory, 'update', 'staging', `cli-${check.latest}-${stamp}`);
  const backupDir = path.join(directory, 'update', 'backup', `cli-${check.latest}-${stamp}`);

  const localHashes = await hashFiles(here, Object.keys(manifest.files));
  const plan = planUpdate({ manifest, localHashes });
  say(`将更新 ${plan.download.length} 个文件，跳过 ${plan.skip.length} 个：`);
  for (const item of plan.download) say(`  ${item.name}`);
  if (dryRun) {
    say('（--dry-run：到此为止，没有改动任何文件）');
    return;
  }
  if (plan.download.length === 0) {
    say('文件内容已经一致（只差版本号），无需更新。');
    return;
  }

  say('下载中…');
  const downloaded = await downloadToStaging({ base: check.base, download: plan.download, stagingDir });
  if (!downloaded.ok) {
    say(`下载失败：${downloaded.error}`);
    process.exitCode = 4;
    return;
  }
  const verified = await verifyStaging({ stagingDir, download: plan.download });
  if (!verified.ok) {
    say(`校验失败：${verified.bad.join(', ')}`);
    process.exitCode = 4;
    return;
  }

  say('替换文件…');
  const applied = await applyFiles({ stagingDir, targetDir: here, backupDir, download: plan.download });
  if (!applied.ok) {
    say(`替换失败：${applied.error}`);
    say(applied.rolledBack ? '已回滚，目录保持更新前的状态。' : '⚠ 回滚失败，请用备份手工恢复：' + backupDir);
    process.exitCode = 5;
    return;
  }

  // 清单最后写：先写会让"中途失败"变成"本地认为已最新"，从此永不再更新。
  await fs.writeFile(path.join(here, 'version.json'), `${JSON.stringify({
    tool: manifest.tool, version: manifest.version, commit: manifest.commit,
    builtAt: new Date().toISOString(), files: manifest.files,
  }, null, 2)}\n`);
  await fs.writeFile(PENDING_FILE, JSON.stringify({
    version: manifest.version, commit: manifest.commit, backupDir, codeDir: here,
    at: new Date().toISOString(), files: plan.download.map((item) => item.name),
  }, null, 2), { mode: 0o600 });

  say(`已替换 ${applied.applied.length} 个文件。`);

  // 网关在跑就重启它；没在跑就什么都不用做（下次启动即新版本）。
  const state = await gatewayState();
  // state.json 里**没有** gatewayPort（那是配置，不是运行状态），必须回读 config.json，
  // 否则非默认端口的装法会被误判成"网关没在跑"，用户以为更新没生效。
  let port = 18772;
  try {
    const config = JSON.parse(await fs.readFile(path.join(directory, 'config.json'), 'utf8'));
    if (Number.isInteger(config?.gatewayPort)) port = config.gatewayPort;
  } catch {
    // 配置读不到就用默认端口：只影响"要不要重启"的判断，不影响文件已替换。
  }
  const running = state?.pid && alive(state.pid) && await listening(port);
  if (!running) {
    say('网关当前没在运行：下次启动就是新版本，无需重启。');
    return;
  }
  say(`网关在运行（pid=${state.pid}），正在重启…`);
  spawn(process.execPath, [path.join(here, 'update-relaunch.mjs'), String(state.pid), String(port)], {
    detached: true, stdio: 'ignore', windowsHide: true,
  }).unref();
  // 让网关自己收到退出信号（比 Stop-Process 温和：它会先收尾、再释放端口）。
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch {
    say(`⚠ 无法结束网关进程 ${state.pid}（权限不足？）请手动重启网关。`);
  }
  say('已发出重启指令，几秒后网关会用新版本起来。');
}

async function cmdRollback() {
  const result = await rollbackPendingUpdate({ directory, codeDir: here });
  if (!result.ok) {
    say(`没有可回滚的更新（${result.code ?? result.error}）。`);
    process.exitCode = 2;
    return;
  }
  say(`已回滚到 ${result.rolledBackTo ?? '上一个版本'}。请重启网关使其生效。`);
}

async function main() {
  const [command = 'status', ...rest] = process.argv.slice(2);
  if (command === 'status') return cmdStatus();
  if (command === 'check') return cmdCheck();
  if (command === 'apply') return cmdApply(rest);
  if (command === 'rollback') return cmdRollback();
  say('用法：node update-cli.mjs [status|check|apply|rollback] [--force] [--dry-run]');
  process.exitCode = 1;
}

await main();
