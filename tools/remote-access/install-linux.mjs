#!/usr/bin/env node
/**
 * Linux 开机自启：生成 / 安装 systemd **用户级** unit（不需要 root）。
 *
 * 为什么用户级：本工具的数据、凭据、frpc 进程都属于当前用户，
 * 用系统级 unit 会以 root 身份跑，反而读不到 `~/.dsh` 与 age 密钥。
 *
 * 三种模式（默认 --print，一个字节都不写）：
 *   --print      只把 unit 内容打到 stdout，方便你自己看 / 重定向到文件
 *   --install    写入 ~/.config/systemd/user/dsh-pal-remote-access.service，
 *                然后打印你必须手动执行的 systemctl 命令
 *   --uninstall  只打印卸载命令，不删文件
 *
 * 本脚本**从不**调用 systemctl、从不启动/停止服务 —— 改系统状态的事由用户按打印出来的
 * 命令自己执行，看得见、可回滚。
 *
 * 用法：
 *   node tools/remote-access/install-linux.mjs --print
 *   node tools/remote-access/install-linux.mjs --install
 *   node tools/remote-access/install-linux.mjs --uninstall
 *   node tools/remote-access/install-linux.mjs --print --node /usr/bin/node --root /opt/dsh-pal
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, ensureDataDir } from './paths.mjs';

export const UNIT_NAME = 'dsh-pal-remote-access.service';
/** 网关日志（与 Windows 一样落在数据目录里）。 */
export const LOG_NAME = 'gateway.log';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * systemd 会把 `%` 当格式符（`%i` 之类），路径里出现 `%` 必须写两次转义。
 * 这是真实踩过的坑：家目录叫 `100%` 的用户 unit 直接解析失败。
 */
function escapeSpecifier(value) {
  return String(value).replace(/%/g, '%%');
}

/** ExecStart 的参数：含空格/引号/反斜杠时按 systemd 规则加引号。 */
function quoteArgument(value) {
  const text = escapeSpecifier(value);
  if (!/[\s"'\\$;]/.test(text)) return text;
  return `"${text.replace(/(["\\])/g, '\\$1')}"`;
}

/** 家目录：优先环境变量，保证同一份代码能在任何机器上算出可读的路径。 */
export function homeDirectory(env = process.env) {
  const raw = env.HOME || env.USERPROFILE || '/home/' + (env.USER || 'user');
  return String(raw).replace(/\\/g, '/').replace(/\/+$/, '');
}

/** systemd 用户单元目录：`$XDG_CONFIG_HOME/systemd/user`，缺省 `~/.config/systemd/user`。 */
export function unitDirectory(env = process.env) {
  const base = env.XDG_CONFIG_HOME ? String(env.XDG_CONFIG_HOME).replace(/\\/g, '/').replace(/\/+$/, '') : `${homeDirectory(env)}/.config`;
  return `${base}/systemd/user`;
}

/**
 * 拼出 unit 文本（纯函数，方便自测）。
 * @param {{node:string,script:string,log:string,workdir:string}} options
 */
export function unitText({ node, script, log, workdir }) {
  return [
    '[Unit]',
    'Description=DSH Pal 远程访问网关',
    'Documentation=https://github.com/yiheng-zyh/DSH-Pal',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSpecifier(workdir)}`,
    // 不写死 node 的绝对路径来源：升级 node 后重跑 --install 即可。
    `Environment=NODE_ENV=production`,
    // systemd 用户实例的默认 PATH 不一定含 /usr/local/bin，nvidia-smi / wg / age 常在那里。
    'Environment=PATH=/usr/local/bin:/usr/bin:/bin',
    `ExecStart=${quoteArgument(node)} ${quoteArgument(script)}`,
    // 网关是常驻进程：崩了就拉起来，5 秒退避避免疯狂重启。
    'Restart=always',
    'RestartSec=5',
    // 停服务时把 frpc 子进程一起收掉，不留孤儿隧道。
    'KillMode=control-group',
    // 日志进数据目录（与 Windows 的 gateway.log 同名），journald 里同样能看。
    `StandardOutput=append:${escapeSpecifier(log)}`,
    `StandardError=append:${escapeSpecifier(log)}`,
    'SyslogIdentifier=dsh-pal-remote-access',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** 解析命令行；不认识的参数直接报错，避免打成半截安装。 */
export function parseArgs(argv) {
  const options = { mode: 'print', node: process.execPath, root: here, data: null, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--print') options.mode = 'print';
    else if (arg === '--install') options.mode = 'install';
    else if (arg === '--uninstall') options.mode = 'uninstall';
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--node' || arg === '--root' || arg === '--data') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw Error(`${arg} 后面要有路径`);
      options[arg.slice(2)] = value;
    } else throw Error(`不认识的参数：${arg}（可用：--print / --install / --uninstall / --node / --root / --data / --help）`);
  }
  return options;
}

function helpText() {
  return [
    'Linux 开机自启配置（systemd 用户级 unit）',
    '',
    '用法：',
    '  node tools/remote-access/install-linux.mjs --print        # 只打印 unit（默认）',
    '  node tools/remote-access/install-linux.mjs --install      # 写入并给出 systemctl 命令',
    '  node tools/remote-access/install-linux.mjs --uninstall    # 打印卸载命令',
    '',
    '可选：--node <node 绝对路径>  --root <remote-access 目录>  --data <数据目录>',
    '',
    '本脚本不会调用 systemctl、不会启动或停止任何服务。',
  ].join('\n');
}

/**
 * 解析目录参数：POSIX 绝对路径（`/opt/...`）原样保留。
 * 在 Windows 上预览时 `path.resolve('/opt/x')` 会拼成 `D:\opt\x`，预览就没意义了。
 */
function resolveDir(value) {
  const text = String(value);
  return text.startsWith('/') ? text.replace(/\\/g, '/').replace(/\/+$/, '') : path.resolve(text);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(helpText());
    return;
  }
  const directory = options.data ? resolveDir(options.data) : dataDir();
  const log = `${String(directory).replace(/\\/g, '/').replace(/\/+$/, '')}/${LOG_NAME}`;
  const root = resolveDir(options.root);
  const script = `${root}/run.mjs`;
  const workdir = root;
  const unit = unitText({ node: options.node, script, log, workdir });
  const target = `${unitDirectory()}/${UNIT_NAME}`;
  const service = UNIT_NAME;

  if (options.mode === 'uninstall') {
    console.log('# 依次执行（本脚本不动系统状态）：');
    console.log(`systemctl --user disable --now ${service}`);
    console.log(`rm -f '${target}'`);
    console.log('systemctl --user daemon-reload');
    console.log('');
    console.log('# 数据目录与日志不会被删除；确认不用了再手动清理：');
    console.log(`# rm -rf '${log.replace(/\/gateway\.log$/, '')}'`);
    return;
  }

  if (process.platform !== 'linux' && options.mode === 'install') {
    throw Error(`--install 只能在 Linux 上执行（当前平台：${process.platform}）。想先看 unit 内容请用 --print`);
  }

  if (options.mode === 'print') {
    // stdout 只有 unit 正文，可以直接 `> dsh-pal-remote-access.service` 存盘。
    console.log(unit);
    if (process.platform !== 'linux') {
      console.error(`# 注意：当前平台是 ${process.platform}，上面的路径按本机算出、不是 Linux 形式；请在目标 Linux 机器上再跑 --print。`);
    }
    console.error(`# 目标文件：${target}`);
    console.error('# 真正安装请执行：node tools/remote-access/install-linux.mjs --install');
    return;
  }

  await ensureDataDir();
  await fs.mkdir(unitDirectory(), { recursive: true });
  await fs.writeFile(target, unit, 'utf8');
  console.log(`已写入 ${target}`);
  console.log('');
  console.log('# 接着手动执行这三条（本脚本不会自己调 systemctl）：');
  console.log('systemctl --user daemon-reload');
  console.log(`systemctl --user enable --now ${service}`);
  console.log(`systemctl --user status ${service} --no-pager`);
  console.log('');
  console.log(`# 看日志：tail -f '${log}'`);
  console.log('# 想让它在你没登录时也自启（开机即连），再执行一次：');
  console.log(`#   loginctl enable-linger ${process.env.USER || '$USER'}`);
  const configFile = `${String(directory).replace(/\\/g, '/').replace(/\/+$/, '')}/config.json`;
  try {
    await fs.access(configFile);
  } catch {
    console.error('');
    console.error(`# 警告：${configFile} 还不存在，服务起来会立刻退出。`);
    console.error('# 先用配置工具写好配置（见 docs/LINUX.md 第 3 步），再 enable。');
  }
}

// 只在直接执行时跑；被 import 时（自测）只导出纯函数。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`失败：${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
