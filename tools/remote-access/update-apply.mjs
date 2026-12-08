/**
 * 网关自更新的执行器：下载 → 校验 → 备份 → 原子替换 → 失败回滚。
 *
 * ── 为什么不整体替换目录 ──
 * 工具目录的路径被**计划任务**（Windows `wscript run-autostart-hidden.vbs`）和
 * **systemd 单元**（Linux `WorkingDirectory=`）写死。整体换目录意味着改那两个
 * 地方，而改计划任务是本项目的红线区（改错等于用户开机后网关不起来，且他
 * 不在电脑前）。所以只换文件，路径永远不变。
 *
 * ── 为什么每个文件都先写 .tmp 再 rename ──
 * 同一目录内 rename 是原子操作：读侧要么看到旧文件，要么看到新文件，
 * 不会读到半截。直接 writeFile 覆盖则有「写到一半进程被杀 → 文件语法错误 →
 * 网关再也起不来」的真实风险。
 *
 * ── 为什么必须先备份再替换 ──
 * 新版本可能**起不来**（语法错误、依赖缺失、平台差异）。备份是唯一能让
 * 「起不来」自动回到「能起来」的东西 —— 没有它，用户只能手动下载。
 *
 * @module remote-access/update-apply
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** 并发下载数。文件都很小（最大 40KB 左右），4 路足够且不惊动 CDN 限流。 */
const CONCURRENCY = 4;

/** 单文件下载超时。 */
const FILE_TIMEOUT_MS = 20000;

/** 允许替换的文件名形态：裸文件名 + 已知扩展名。 */
const ALLOWED_EXT = /\.(mjs|js|ps1|vbs|cs|cmd|json)$/i;

/** 下载用的临时文件名后缀（同一目录内 rename 才是原子的）。 */
const TMP_SUFFIX = '.tmp-replace';

/**
 * 算出这次要换哪些文件。
 *
 * 判定只依赖 sha256，不依赖版本号：同一个版本号但内容不同（忘了 bump）也能更新，
 * 这也是版本号忘记改时唯一的兜底。
 *
 * @returns {{download:Array<{name:string,hash:string}>, skip:string[], total:number}}
 */
export function planUpdate({ manifest, localHashes }) {
  const download = [];
  const skip = [];
  for (const [name, hash] of Object.entries(manifest?.files ?? {})) {
    if (localHashes?.[name] === hash) skip.push(name);
    else download.push({ name, hash });
  }
  return { download, skip, total: download.length };
}

/** 算一个目录里若干文件的 sha256 表；读不到的键不出现（视为"本地没有"）。 */
export async function hashFiles(dir, names) {
  const out = {};
  for (const name of names) {
    try {
      out[name] = await sha256File(path.join(dir, name));
    } catch {
      // 文件不存在或不可读：不写键，planUpdate 会把它当成需要下载。
    }
  }
  return out;
}

/** 单个文件的 sha256（流式，避免把大文件整个读进内存）。 */
export async function sha256File(file) {
  const hash = createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    const stream = handle.createReadStream();
    for await (const chunk of stream) hash.update(chunk);
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest('hex');
}

/**
 * 把需要的文件下载到 staging 目录，**每个文件下载后立刻校验 sha256**。
 *
 * 校验放在下载阶段而不是全部下完再统一校验：一个坏文件就应该立刻失败并说出
 * 是哪个，而不是等 40 个文件拉完才报「有一个不对」。
 *
 * @param {object} options
 * @param {string} options.base 镜像前缀（如 https://raw.githubusercontent.com/.../tools/remote-access）
 * @param {Array<{name:string,hash:string}>} options.download
 * @param {string} options.stagingDir
 */
export async function downloadToStaging({ base, download, stagingDir, fetchImpl = fetch, log = () => {} }) {
  await fs.mkdir(stagingDir, { recursive: true });
  const queue = [...download];
  const failures = [];
  let done = 0;

  async function worker(id) {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      if (!ALLOWED_EXT.test(item.name)) {
        failures.push(`${item.name} 扩展名不在白名单`);
        continue;
      }
      try {
        const response = await fetchImpl(`${base}/${item.name}`, {
          signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
          headers: { accept: 'application/octet-stream', 'user-agent': 'dsh-pal-remote-access' },
          cache: 'no-store',
        });
        if (!response.ok) throw Error(`HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== item.hash) {
          throw Error(`sha256 不符（期望 ${item.hash.slice(0, 12)}…，实得 ${actual.slice(0, 12)}…）`);
        }
        await fs.writeFile(path.join(stagingDir, item.name), bytes);
        done += 1;
        log(`update: 已下载 ${item.name} (${done}/${download.length})`);
      } catch (error) {
        failures.push(`${item.name} ${String(error?.message ?? error).slice(0, 120)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, download.length || 1) }, (_, i) => worker(i)));
  if (failures.length > 0) {
    // 这个日志文件在数据目录，供「为什么更新失败」取证；不写进代码目录。
    return { ok: false, error: failures.slice(0, 8).join('；'), failed: failures.length };
  }
  return { ok: true, downloaded: done };
}

/**
 * 校验 staging 里每个文件都在、且哈希正确（下载阶段已校验过一次，
 * 这里再校验是为了覆盖「下载完成后到替换前被别的程序动过」）。
 */
export async function verifyStaging({ stagingDir, download }) {
  const bad = [];
  for (const item of download) {
    try {
      const actual = await sha256File(path.join(stagingDir, item.name));
      if (actual !== item.hash) bad.push(item.name);
    } catch {
      bad.push(item.name);
    }
  }
  return { ok: bad.length === 0, bad };
}

/**
 * 把 staging 里的文件应用到目标目录。
 *
 * 返回 {ok, applied, skipped} 或 {ok:false, error, rolledBack}。
 * 失败时**已经替换过的文件会按逆序回滚**，保证目录回到调用前的状态。
 */
export async function applyFiles({ stagingDir, targetDir, backupDir, download, log = () => {} }) {
  await fs.mkdir(backupDir, { recursive: true });
  /** @type {Array<{name:string,backup:string|null}>} */
  const applied = [];
  try {
    for (const item of download) {
      const target = path.join(targetDir, item.name);
      const backup = path.join(backupDir, item.name);
      let had = false;
      try {
        await fs.copyFile(target, backup);
        had = true;
      } catch {
        // 本地原本没有这个文件（新增文件）：备份为空即可，回滚时删掉它。
      }
      const temporary = path.join(targetDir, `${item.name}${TMP_SUFFIX}`);
      await fs.copyFile(path.join(stagingDir, item.name), temporary);
      await fs.rename(temporary, target);
      applied.push({ name: item.name, backup: had ? backup : null });
      log(`update: 已替换 ${item.name}`);
    }
    return { ok: true, applied: applied.map((entry) => entry.name) };
  } catch (error) {
    const rollback = await restoreBackup({ backupDir, targetDir, applied });
    return {
      ok: false,
      error: String(error?.message ?? error).slice(0, 300),
      rolledBack: rollback.ok,
      rollbackError: rollback.error ?? null,
      applied: applied.map((entry) => entry.name),
    };
  }
}

/** 按已应用清单逆序回滚（有备份的还原，没备份的删掉）。 */
export async function restoreBackup({ backupDir, targetDir, applied }) {
  const errors = [];
  for (const entry of [...applied].reverse()) {
    const target = path.join(targetDir, entry.name);
    try {
      if (entry.backup) {
        const temporary = `${target}${TMP_SUFFIX}`;
        await fs.copyFile(entry.backup, temporary);
        await fs.rename(temporary, target);
      } else {
        await fs.unlink(target);
      }
    } catch (error) {
      errors.push(`${entry.name} ${String(error?.message ?? error).slice(0, 80)}`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, error: errors.join('；') };
}

/** 从备份目录整体还原（用于「新版本起不来」时的自动回退）。 */
export async function rollbackFromDirectory({ backupDir, targetDir }) {
  let names = [];
  try {
    names = await fs.readdir(backupDir);
  } catch {
    return { ok: false, error: `备份目录不可读：${backupDir}` };
  }
  const applied = names.map((name) => ({ name, backup: path.join(backupDir, name) }));
  return restoreBackup({ backupDir, targetDir, applied });
}

/**
 * 开发机保护：本工具目录在 git 工作区里时，默认**不做**自动替换。
 *
 * 作者本机就是 `D:\dsh-mobile`（私有源）和公开仓源码目录 —— 自动替换会弄脏
 * 工作区、让「未推送改动」清单失真，最坏还会把未提交的代码覆盖掉。
 * 真实用户是从 GitHub 下载 zip 解压的，那里没有 .git，更新照常生效。
 */
export async function insideGitWorktree(dir) {
  let current = path.resolve(dir);
  for (let i = 0; i < 8; i += 1) {
    try {
      await fs.access(path.join(current, '.git'));
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
  return null;
}

/**
 * 启动失败后的自动回退：读 `update-pending.json`，把备份整体还原，并纠正版本清单。
 *
 * 这个函数被两处调用：update-service 的启动确认流程，以及 run.mjs 顶层的
 * 启动异常处理器 —— 后者所在时机 update-service 可能都还没构造出来，
 * 所以逻辑必须放在这里（纯函数式，只依赖数据目录与代码目录）。
 */
export async function rollbackPendingUpdate({ directory, codeDir = path.dirname(fileURLToPath(new URL(import.meta.url))) }) {
  const pendingFile = path.join(directory, 'update-pending.json');
  let pending = null;
  try {
    pending = JSON.parse(await fs.readFile(pendingFile, 'utf8'));
  } catch {
    return { ok: false, code: 'no-pending' };
  }
  const targetDir = pending.codeDir ?? codeDir;
  const result = await rollbackFromDirectory({ backupDir: pending.backupDir, targetDir });
  if (!result.ok) return result;
  await fs.unlink(pendingFile).catch(() => {});
  // 备份里没有 version.json（它不在文件清单里），必须单独把版本号退回去：
  // 否则会陷入「代码回滚了、本地却认为已是最新 → 永远不再更新」。
  try {
    const backupManifest = JSON.parse(await fs.readFile(path.join(pending.backupDir, 'version.json'), 'utf8'));
    await fs.writeFile(path.join(targetDir, 'version.json'), JSON.stringify(backupManifest, null, 2));
  } catch {
    await fs.unlink(path.join(targetDir, 'version.json')).catch(() => {});
  }
  return { ok: true, rolledBackTo: pending.version, backupDir: pending.backupDir };
}

/** 清理旧的 staging/backup，只保留最近 `keep` 份（避免数据目录无限膨胀）。 */
export async function pruneDirectories(rootDir, keep = 2) {
  let entries = [];
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const stale = dirs.slice(0, Math.max(0, dirs.length - keep));
  for (const name of stale) {
    await fs.rm(path.join(rootDir, name), { recursive: true, force: true }).catch(() => {});
  }
}
