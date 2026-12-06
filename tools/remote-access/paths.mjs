/**
 * 数据目录解析的唯一入口。
 *
 * 为什么单独一个文件：数据目录曾经散落在 `secure-store.mjs`、`show-pair.mjs`、
 * `configure.mjs`、插件 `lib/index.js`、`lib/overview.js` 各自的 `process.env.LOCALAPPDATA`
 * 拼串里，共 5 处。改一处漏四处 = 「装了凭据、配对角却指向另一个空目录」这种
 * 只能靠猜的故障。把所有平台分支收进一个纯函数，别处只允许 import。
 *
 * 规则（优先级从上到下）：
 *   PAL_DATA_DIR  显式指定（容器挂卷用；也让同一台机器跑两份网关成为可能）
 *   Windows  %LOCALAPPDATA%\DSHPal\remote-access
 *   POSIX    $XDG_DATA_HOME/DSHPal/remote-access（缺省 ~/.local/share）
 *
 * 用 `path.win32` / `path.posix` 分别拼：同一份代码在 Windows 上测试 POSIX 分支时
 * 也能得到 `/home/xxx/.local/share/...` 这种可断言的字符串，不会混出反斜杠。
 *
 * @module remote-access/paths
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 应用名，仅在这里出现一次。 */
const APP_DIR = 'DSHPal';
/** 本工具在应用目录下的子目录名。 */
const TOOL_DIR = 'remote-access';

/**
 * 显式覆盖：容器部署时数据目录由卷决定（`DSHPAL_DATA_DIR=/data`），不能跟着镜像里
 * 的家目录跑 —— 否则容器一重建，配对凭据和重启进度全丢。
 */
function overrideDir(env, platform) {
  const raw = String(env.PAL_DATA_DIR || '').trim();
  if (!raw) return null;
  const text = platform === 'win32' ? path.win32.normalize(raw) : path.posix.normalize(raw);
  // 保留根目录本身（'/data/' → '/data'，但别把 '/' 变成空串）
  return text.length > 1 ? text.replace(/[\\/]+$/, '') || text : text;
}

/**
 * 家目录：优先用环境变量，保证纯函数可测；再退回 os.homedir()。
 * POSIX 分支统一把反斜杠换成 `/`，避免在 Windows 上跑测试时拼出混合分隔符。
 */
function homeDir(env, platform) {
  const raw = platform === 'win32'
    ? env.USERPROFILE || env.HOME || os.homedir()
    : env.HOME || env.USERPROFILE || os.homedir();
  const text = String(raw || '');
  return platform === 'win32' ? text : text.replace(/\\/g, '/');
}

/**
 * 解析数据目录（纯函数：只算字符串，不建目录、不碰磁盘）。
 *
 * @param {Record<string,string|undefined>} [env] 环境变量表，测试可注入
 * @param {NodeJS.Platform} [platform] 目标平台，默认当前平台
 * @returns {string} 数据目录绝对路径
 */
export function dataDir(env = process.env, platform = process.platform) {
  const override = overrideDir(env, platform);
  if (override) return override;
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA;
    if (!base) throw Error('LOCALAPPDATA 未设置，无法确定 Pal 数据目录');
    return path.win32.join(String(base), APP_DIR, TOOL_DIR);
  }
  const base = env.XDG_DATA_HOME
    ? String(env.XDG_DATA_HOME).replace(/\/+$/, '')
    : `${homeDir(env, platform)}/.local/share`;
  return path.posix.join(base, APP_DIR, TOOL_DIR);
}

/**
 * 配置目录（systemd 用户单元、插件配置都放这里）。
 * POSIX：$XDG_CONFIG_HOME 或 ~/.config；Windows：%APPDATA%（Linux 安装脚本不会用到）。
 */
export function configDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const base = env.APPDATA;
    if (!base) throw Error('APPDATA 未设置，无法确定配置目录');
    return path.win32.join(String(base), APP_DIR);
  }
  const base = env.XDG_CONFIG_HOME
    ? String(env.XDG_CONFIG_HOME).replace(/\/+$/, '')
    : `${homeDir(env, platform)}/.config`;
  return path.posix.join(base, APP_DIR);
}

/**
 * 确保数据目录存在并返回路径。
 * POSIX 上目录权限收紧到 0700：里面放的是加密凭据、`.store-key` 与网关日志。
 * `mkdir` 的 mode 会被 umask 削，所以再显式 `chmod` 一次（已存在的目录也一并纠正）。
 */
export async function ensureDataDir(env = process.env, platform = process.platform) {
  const dir = dataDir(env, platform);
  await fs.mkdir(dir, { recursive: true, mode: platform === 'win32' ? 0o755 : 0o700 });
  if (platform !== 'win32') {
    try { await fs.chmod(dir, 0o700); } catch { /* 文件系统不支持 chmod 时不要让网关起不来 */ }
  }
  return dir;
}
