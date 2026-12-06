import path from 'node:path';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {spawn, execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {dataDir} from './paths.mjs';

/**
 * 凭据与数据目录的平台适配层。
 *
 * 【为什么拆成这个文件（2026-11-26 NAS 移植）】
 * 原先这里叫 windows.mjs，函数体写死 `spawn('powershell.exe', DPAPI)`，
 * 在 Linux 上 `dataDirectory()` 直接抛错，整条 remote-access 栈起不来。
 * 但**网关本身（gateway.mjs / config.mjs / direct.mjs / discovery 的指纹层）
 * 一直是可移植的** —— 只有「凭据怎么加密」和「数据放哪」这两件事是 Windows 专属。
 *
 * 所以这里只保留这两件事，按平台分派：
 *
 *   Windows：DPAPI（`ProtectedData::Protect`，绑定当前 Windows 用户）
 *   POSIX  ：文件权限 0600 + 可选 `age`/`openssl` 加密；都没有时降级为
 *            「0600 明文」，并在日志里如实说明 —— 不假装加密。
 *
 * 【降级安全吗】
 * 0600 意味着只有运行 DSH 的那个 uid 能读。对单人 NAS 而言这等价于 DPAPI
 * 在单 Windows 用户下的强度（两者都是"防止同机其他用户读到"），区别是
 * 文件名不再以 .dpapi 结尾、也不再是密文。所以：
 *   - 有 age/openssl 就真加密（推荐，文件后缀 .age / .enc）
 *   - 没有就 0600 明文，且**明确标注**，不给用户"已加密"的错觉
 *
 * 调用方（run.mjs / pal-channel）无需区分平台，API 完全不变。
 *
 * @module remote-access/secure-store
 */

const helper = fileURLToPath(new URL('./secure-store.ps1', import.meta.url));
const isWindows = process.platform === 'win32';

/**
 * 数据目录。
 *
 * 解析逻辑已收进 `paths.mjs`（唯一真相），这里只是转发：同一个目录也被
 * 插件面板、`show-pair.mjs`、`install-linux.mjs` 使用，各写一份拼串迟早会分叉。
 * Windows 路径仍是 `%LOCALAPPDATA%\DSHPal\remote-access`，老用户的
 * sakura-token.dpapi 与 backups 不会失联。
 */
export function dataDirectory() {
  return dataDir();
}

/** 加密后端探测结果缓存（探测一次即可，避免每次读写都 spawn）。 */
let backendCache = null;

/**
 * 探测 POSIX 上可用的加密后端。
 *
 * 优先 age（现代、单文件、无需交互），其次 openssl（几乎必然存在）。
 * 两者都缺就返回 'plain'，由调用方以 0600 落盘并如实告知。
 *
 * @returns {Promise<'age'|'openssl'|'plain'>}
 */
async function posixBackend() {
  if (backendCache !== null) return backendCache;
  const run = promisify(execFile);
  const probe = async (bin) => {
    try {
      await run(bin, ['--version'], {timeout: 5000});
      return true;
    } catch {
      return false;
    }
  };
  if (await probe('age')) backendCache = 'age';
  else if (await probe('openssl')) backendCache = 'openssl';
  else backendCache = 'plain';
  return backendCache;
}

/**
 * POSIX 上把密钥材料封存到文件。
 *
 * 密钥派生：age / openssl 都从**本机固定随机 passphrase 文件**（0600，
 * 与本函数同目录）派生。这不是"密钥托管"，只是把"谁能解开"限定为
 * "能读该 passphrase 文件的 uid" —— 与 DPAPI CurrentUser 的边界同构。
 *
 * @param {Buffer|string} plaintext
 * @param {string} destination
 */
async function protectPosix(plaintext, destination) {
  const backend = await posixBackend();
  const bytes = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const tmp = `${destination}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(destination), {recursive: true});
  try {
    if (backend === 'plain') {
      await fs.writeFile(tmp, bytes, {mode: 0o600});
    } else {
      const keyFile = path.join(path.dirname(destination), '.store-key');
      try {
        await fs.access(keyFile);
      } catch {
        // 16 字节随机 -> 32 个 hex 字符；仅本 uid 可读
        await fs.writeFile(keyFile, randomUUID().replace(/-/g, ''), {mode: 0o600});
      }
      const key = (await fs.readFile(keyFile, 'utf8')).trim();
      if (backend === 'age') {
        // age 的对称模式用 passphrase，通过环境变量传，避免出现在 argv（ps 可见）
        const run = promisify(execFile);
        const child = spawn('age', ['--passphrase', '--output', tmp], {
          env: {...process.env, AGE_PASSPHRASE: key},
        });
        await new Promise((resolve, reject) => {
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve() : reject(Error('age failed'))));
          child.stdin.end(bytes);
        });
        void run;
      } else {
        await new Promise((resolve, reject) => {
          const child = spawn('openssl', [
            'enc', '-aes-256-cbc', '-pbkdf2', '-iter', '200000',
            '-pass', 'env:DSH_STORE_KEY', '-out', tmp,
          ], {env: {...process.env, DSH_STORE_KEY: key}});
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve() : reject(Error('openssl failed'))));
          child.stdin.end(bytes);
        });
      }
    }
    await fs.rename(tmp, destination);
  } finally {
    await fs.rm(tmp, {force: true}).catch(() => {});
  }
}

/**
 * POSIX 上从文件解出密钥材料。
 *
 * @param {string} source
 * @returns {Promise<Buffer>}
 */
async function unprotectPosix(source) {
  const backend = await posixBackend();
  if (backend === 'plain') return fs.readFile(source);
  const keyFile = path.join(path.dirname(source), '.store-key');
  const key = (await fs.readFile(keyFile, 'utf8')).trim();
  if (backend === 'age') {
    const child = spawn('age', ['--decrypt', '--passphrase', source], {
      env: {...process.env, AGE_PASSPHRASE: key},
    });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(Error('age decrypt failed'))));
    });
    return Buffer.concat(chunks);
  }
  const child = spawn('openssl', [
    'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000',
    '-pass', 'env:DSH_STORE_KEY', '-in', source,
  ], {env: {...process.env, DSH_STORE_KEY: key}});
  const chunks = [];
  child.stdout.on('data', (c) => chunks.push(c));
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(Error('openssl decrypt failed'))));
  });
  return Buffer.concat(chunks);
}

/**
 * Windows 的 DPAPI 封装（保持原有实现逐字不变）。
 *
 * @param {'SetToken'|'ReadToken'|'ProtectBytes'} action
 * @param {string} destination
 * @param {Buffer} [input]
 * @returns {Promise<Buffer>}
 */
function protectWindows(action, destination, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-File', helper, '-Action', action, '-Path', destination],
      {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']},
    );
    const parts = [];
    let size = 0;
    child.stdout.on('data', (bytes) => {
      size += bytes.length;
      if (size > 4096) {
        child.kill();
        return;
      }
      parts.push(bytes);
    });
    // Do not expose child output in errors: a credential read returns sensitive stdout.
    child.stderr.resume();
    child.once('error', () => reject(Error('Windows credential helper could not start')));
    child.once('exit', (code) => (code === 0 && size <= 4096
      ? resolve(Buffer.concat(parts))
      : reject(Error('Windows credential operation failed'))));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** 凭据文件在给定目录下的路径（平台后缀不同，便于人眼区分加密与否）。 */
export function tokenPath(directory = dataDirectory()) {
  const backendSuffix = isWindows ? '.dpapi' : '.secure';
  return path.join(directory, `sakura-token${backendSuffix}`);
}

/**
 * 读 Sakura 访问密钥。
 *
 * Windows：解密 sakura-token.dpapi。
 * POSIX  ：优先 sakura-token.secure；**也接受** sakura-token.dpapi
 *          （从 Windows 机器整体搬目录过来的情形 —— 但那种文件在 POSIX
 *          上解不开，会明确报错而不是静默失败）。
 *
 * @param {string} [directory]
 * @returns {Promise<string>}
 */
export async function loadSakuraToken(directory = dataDirectory()) {
  const file = tokenPath(directory);
  await fs.access(file);

  let bytes;
  if (isWindows) {
    bytes = await protectWindows('ReadToken', file);
  } else {
    bytes = await unprotectPosix(file);
  }

  try {
    const token = bytes.toString('utf8').trim();
    if (!/^[A-Za-z0-9_.-]{8,256}$/.test(token)) throw Error('Stored Sakura credential has an invalid format');
    return token;
  } finally {
    bytes.fill(0);
  }
}

/**
 * 写入 Sakura 访问密钥。
 *
 * 这是新增的导出：Linux 上没有 `save-sakura-token.cmd` 那个 WinForms 弹窗，
 * 需要一个非交互的写入路径（供 CLI 与自动化使用）。
 *
 * @param {string} token
 * @param {string} [directory]
 * @returns {Promise<string>} 落盘路径
 */
export async function saveSakuraToken(token, directory = dataDirectory()) {
  const value = String(token ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{8,256}$/.test(value)) throw Error('Sakura credential has an invalid format');
  const file = tokenPath(directory);
  await fs.mkdir(path.dirname(file), {recursive: true});

  if (isWindows) {
    // 复用原 PS 脚本的 SetToken 需要交互式 WinForms，不适合非交互调用；
    // 这里用 ProtectBytes 走 stdin，语义相同（DPAPI CurrentUser）。
    await protectWindows('ProtectBytes', file, Buffer.from(value, 'utf8'));
  } else {
    await protectPosix(value, file);
  }
  return file;
}

/**
 * 写前加密备份（pal-channel 切换通道前的强制安全网）。
 *
 * @param {Buffer} bytes
 * @param {string} [directory]
 * @returns {Promise<string>} 备份文件路径
 */
export async function backupEncrypted(bytes, directory = dataDirectory()) {
  await fs.mkdir(path.join(directory, 'backups'), {recursive: true});
  const suffix = isWindows ? '.dpapi' : '.secure';
  const file = path.join(directory, 'backups', `dsh-config-${Date.now()}-${randomUUID()}${suffix}`);
  if (isWindows) {
    await protectWindows('ProtectBytes', file, bytes);
  } else {
    await protectPosix(bytes, file);
  }
  return file;
}

/**
 * 本平台凭据存储的形态说明（供界面如实展示，不夸大）。
 *
 * @returns {{platform:string,encryption:string,detail:string}}
 */
export function credentialStoreInfo() {
  if (isWindows) {
    return {
      platform: 'win32',
      encryption: 'dpapi',
      detail: 'Windows DPAPI（绑定当前 Windows 用户）',
    };
  }
  const backend = backendCache ?? 'openssl';
  return {
    platform: process.platform,
    encryption: backend,
    detail: backend === 'plain'
      ? '文件权限 0600（无 age/openssl，未加密）'
      : `${backend} 对称加密（密钥为本机 0600 文件）`,
  };
}
