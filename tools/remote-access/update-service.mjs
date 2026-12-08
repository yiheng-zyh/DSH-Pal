/**
 * 网关自更新的编排层：定时检查、空闲时自动应用、状态上报、控制面端点。
 *
 * ── 为什么「自动应用」是默认行为 ──
 * 用户装的是手机 App + 电脑端网关，他**不会**定期去电脑上点更新；如果更新需要
 * 用户主动做，那新特性就是永远送不到的东西（这是本次改动的出发点）。
 * 所以：检查 → 下载 → 校验 → 替换 全自动，唯一的时机约束是「有点空闲」——
 * 网关正在承载手机请求时替换文件不会中断已建立的连接，但重启会，所以等空闲。
 *
 * ── 为什么失败必须能自己回到能用的状态 ──
 * 新版本可能起不来（语法错、平台差异、依赖缺失）。若只是「替换后退出」，
 * 用户得到的是**一个起不来的网关**，而且他不在电脑前 —— 那比不更新糟得多。
 * 因此有两条回滚路径：
 *   1. 替换过程中任何一步失败 → 立即按备份逆序回滚（update-apply.mjs）；
 *   2. 替换成功但新进程起不来 → 下次启动时发现 `update-pending.json` 还在，
 *      自动整体回滚并继续用旧版本（本文件 recoverAfterStartupFailure）。
 *
 * @module remote-access/update-service
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  TOOL_ROOT,
  MANIFEST_FILE,
  checkForUpdate,
  localVersion,
  readLocalManifest,
} from './update-check.mjs';
import {
  applyFiles,
  downloadToStaging,
  hashFiles,
  insideGitWorktree,
  planUpdate,
  pruneDirectories,
  rollbackPendingUpdate,
  verifyStaging,
} from './update-apply.mjs';

/** 控制面前缀（与重启控制面并列，App 侧按同一套鉴权访问）。 */
export const UPDATE_PREFIX = '/pal-control/update';

/** 默认检查间隔：30 分钟。太频繁没必要（发布不是每分钟的事），太稀会让"新特性"姗姗来迟。 */
const DEFAULT_CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** 启动后等多久做第一次检查：避开开机时 frpc 建隧道、DSH 发现的忙期。 */
const DEFAULT_INITIAL_DELAY_MS = 90 * 1000;

/** 空闲判定窗口：这段时间内没有业务请求才算"可以重启"。 */
const IDLE_WINDOW_MS = 45 * 1000;

/** 状态文件（数据目录，不属于代码）。 */
const STATE_FILE = 'update-state.json';
/** 应用完成后、重启前写下的「待确认」标记。启动成功才删，起不来就靠它回滚。 */
const PENDING_FILE = 'update-pending.json';

/**
 * @param {object} options
 * @param {string} options.directory 数据目录（状态/备份/staging 都在这里）
 * @param {string} [options.codeDir] 代码目录（默认本模块所在目录）
 * @param {(message:string)=>void} [options.log]
 * @param {boolean} [options.dryRun] 只走流程不碰文件（联调/测试）
 * @param {boolean} [options.allowGitRepo] 允许在 git 工作区里自动替换（开发机默认禁止）
 * @param {typeof fetch} [options.fetchImpl] 测试注入
 * @param {number} [options.checkIntervalMs]
 * @param {number} [options.initialDelayMs]
 * @param {boolean} [options.autoApply] 空闲时自动应用
 * @param {()=>boolean} [options.isIdle] 现在是否空闲（默认永远空闲）
 * @param {()=>void} [options.restarter] 替换成功后如何重启（默认直接退出，交给 watchdog/systemd）
 * @param {(cookie:string|undefined)=>Promise<boolean>} [options.authorize] 控制面鉴权
 * @param {()=>number} [options.now]
 */
export function createUpdateService({
  directory,
  codeDir = TOOL_ROOT,
  log = () => {},
  dryRun = false,
  allowGitRepo = false,
  fetchImpl = fetch,
  checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  autoApply = true,
  isIdle = () => true,
  restarter = null,
  authorize = null,
  now = () => Date.now(),
} = {}) {
  const stagingRoot = path.join(directory, 'update', 'staging');
  const backupRoot = path.join(directory, 'update', 'backup');
  const stateFile = path.join(directory, STATE_FILE);
  const pendingFile = path.join(directory, PENDING_FILE);

  /**
   * 运行期状态。`phase` 只有这些值，控制面与 state.json 共用同一套词：
   * idle / checking / downloading / applying / restarting / done / failed。
   */
  const state = {
    phase: 'idle',
    local: null,
    localCommit: null,
    latest: null,
    latestCommit: null,
    updateAvailable: null,
    source: null,
    checkedAt: null,
    appliedVersion: null,
    lastError: null,
    // 依赖变化单独标记：代码更新完但依赖没装，表现是"启动报错"，必须让用户看见原因。
    depsChanged: false,
    autoApply,
  };

  let timer = null;
  let initialTimer = null;
  /** 串行化：检查/应用不允许并发（两个同时替换文件 = 目录混杂）。 */
  let busy = null;
  let lastWriteChain = Promise.resolve();

  /** 原子落盘（状态是诊断数据，写失败不影响网关运行）。 */
  function persist() {
    const payload = JSON.stringify({ ...state, at: new Date(now()).toISOString() }, null, 2);
    lastWriteChain = lastWriteChain
      .then(async () => {
        const temporary = `${stateFile}.tmp`;
        await fs.writeFile(temporary, payload, { mode: 0o600 });
        await fs.rename(temporary, stateFile);
      })
      .catch(() => {});
    return lastWriteChain;
  }

  function setPhase(phase, extra = {}) {
    Object.assign(state, extra, { phase });
    void persist();
    log(`update: ${phase}${extra.lastError ? ` (${extra.lastError})` : ''}`);
  }

  function serialize(task) {
    if (busy) return Promise.resolve({ ok: false, error: 'busy' });
    busy = (async () => task())().finally(() => { busy = null; });
    return busy;
  }

  /**
   * 把本地版本先填进状态，**不联网**。
   *
   * 为什么必须有：`state.local` 原来只在 `checkNow` 里赋值，而首查在启动 90 秒后。
   * 那 90 秒里 App 读 `/api/pair/status` 拿到 `local=null`，会按"版本未知 = 过低"
   * 提示用户升级 —— 明明刚重启过的新网关也被催，属于假报警。
   * 本地版本读磁盘就有，没有任何理由等网络。
   */
  async function prime() {
    try {
      state.local = await localVersion(codeDir);
      const manifest = await readLocalManifest(codeDir);
      state.localCommit = manifest?.commit ?? null;
      await persist();
    } catch (error) {
      // 读不到就保持 null（后面 checkNow 会再试），但要留一行日志 ——
      // 静默吞掉会让「版本一直是未知」变成没有线索的怪现象。
      log(`update: 本地版本读取失败 ${String(error?.message ?? error).slice(0, 120)}`);
    }
  }

  /** 检查一次（不下载）。force=true 时忽略"刚查过"的节流。 */
  async function checkNow({ force = false } = {}) {
    if (!force && state.checkedAt && now() - Date.parse(state.checkedAt) < 60 * 1000) {
      return { ok: true, cached: true, ...publicState() };
    }
    setPhase('checking');
    const localManifest = await readLocalManifest(codeDir);
    const result = await checkForUpdate({ fetchImpl, dir: codeDir });
    state.checkedAt = result.checkedAt;
    state.local = result.local ?? null;
    state.localCommit = result.localCommit ?? localManifest?.commit ?? null;
    if (!result.ok) {
      setPhase('failed', { lastError: result.error ?? '检查失败' });
      return { ok: false, error: state.lastError, ...publicState() };
    }
    state.latest = result.latest;
    state.latestCommit = result.latestCommit ?? null;
    state.source = result.source;
    state.updateAvailable = result.updateAvailable;
    setPhase('idle', { lastError: null });
    return { ok: true, ...publicState(), files: result.files, base: result.base };
  }

  /**
   * 应用一次更新（下载 → 校验 → 替换 → 重启）。
   *
   * 成功返回 202：此时**文件已经是新的**，但当前进程仍在跑旧代码，
   * 重启由调用方在返回后触发（不能在这里 await 重启，否则请求断在半路）。
   */
  async function applyNow({ reason = 'manual', check = null } = {}) {
    return serialize(async () => {
      if (state.phase !== 'idle') {
        return { ok: false, status: 409, error: 'busy', phase: state.phase };
      }
      const fresh = check ?? (await checkNow({ force: true }));
      if (!fresh.ok) return { ok: false, status: 502, error: fresh.error ?? '检查失败' };
      if (!fresh.updateAvailable) {
        setPhase('idle', { updateAvailable: false });
        return { ok: true, status: 200, code: 'already-latest', ...publicState() };
      }

      // 开发机保护：git 工作区里自动替换会弄脏「未推送改动」，也可能覆盖未提交代码。
      if (!allowGitRepo) {
        const worktree = await insideGitWorktree(codeDir);
        if (worktree) {
          setPhase('idle', { lastError: null, updateAvailable: true, blockedBy: 'git-worktree', worktree });
          return {
            ok: false,
            status: 409,
            error: 'git-worktree',
            worktree,
            note: '本工具目录在 git 工作区里（开发机装法），自动替换会覆盖未提交的代码，已跳过。请走源码同步流程。',
            ...publicState(),
          };
        }
      }

      const manifest = { tool: 'dsh-pal-remote-access', version: fresh.latest, commit: fresh.latestCommit, files: fresh.files };
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const stagingDir = path.join(stagingRoot, `v-${fresh.latest}-${stamp}`);
      const backupDir = path.join(backupRoot, `v-${fresh.latest}-${stamp}`);

      try {
        setPhase('downloading', { lastError: null, updateAvailable: true });
        const localHashes = await hashFiles(codeDir, Object.keys(manifest.files));
        const plan = planUpdate({ manifest, localHashes });
        if (plan.download.length === 0) {
          // 版本号变了但文件内容没变（只动了清单/文档）：更新本地清单，不重启。
          await writeLocalManifest(manifest);
          setPhase('idle', { updateAvailable: false, appliedVersion: fresh.latest });
          return { ok: true, status: 200, code: 'no-file-change', ...publicState() };
        }

        if (dryRun) {
          setPhase('idle', { lastError: null, updateAvailable: true });
          return { ok: true, status: 200, code: 'dry-run', plan: plan.download.map((item) => item.name), ...publicState() };
        }

        const downloaded = await downloadToStaging({
          base: fresh.base,
          download: plan.download,
          stagingDir,
          fetchImpl,
          log,
        });
        if (!downloaded.ok) throw Error(`下载失败：${downloaded.error}`);

        const verified = await verifyStaging({ stagingDir, download: plan.download });
        if (!verified.ok) throw Error(`校验失败：${verified.bad.join(', ')}`);

        setPhase('applying', { lastError: null });
        // package.json 在文件清单里：它变了通常意味着依赖也变了，必须提示（不自动装）。
        state.depsChanged = plan.download.some((item) => item.name === 'package.json');

        const applied = await applyFiles({
          stagingDir,
          targetDir: codeDir,
          backupDir,
          download: plan.download,
          log,
        });
        if (!applied.ok) {
          setPhase('failed', { lastError: applied.error });
          return { ok: false, status: 500, error: applied.error, rolledBack: applied.rolledBack, ...publicState() };
        }

        // 清单最后写：它是"本地已是最新"的唯一凭据，先写会导致中途失败后
        // 下次检查认为"已最新"，从而永远不再更新。
        await writeLocalManifest(manifest);
        await fs.writeFile(
          pendingFile,
          JSON.stringify({
            version: fresh.latest,
            commit: fresh.latestCommit,
            backupDir,
            codeDir,
            at: new Date(now()).toISOString(),
            files: plan.download.map((item) => item.name),
          }, null, 2),
          { mode: 0o600 },
        );
        await pruneDirectories(stagingRoot, 2);
        await pruneDirectories(backupRoot, 2);

        setPhase('restarting', { updateAvailable: false, appliedVersion: fresh.latest, lastError: null });
        return {
          ok: true,
          status: 202,
          code: 'applied',
          applied: applied.applied,
          needsRestart: true,
          depsChanged: state.depsChanged,
          ...publicState(),
        };
      } catch (error) {
        // 走到这里说明失败发生在替换之前（下载/校验/写清单）：目录没被动过。
        setPhase('failed', { lastError: String(error?.message ?? error).slice(0, 300) });
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        return { ok: false, status: 500, error: state.lastError, ...publicState() };
      }
    });
  }

  /** 把远端清单写成本地 version.json（原子替换）。 */
  async function writeLocalManifest(manifest) {
    const payload = JSON.stringify({
      tool: manifest.tool,
      version: manifest.version,
      commit: manifest.commit,
      builtAt: new Date(now()).toISOString(),
      files: manifest.files,
    }, null, 2);
    const target = path.join(codeDir, MANIFEST_FILE);
    const temporary = `${target}.tmp`;
    await fs.writeFile(temporary, payload);
    await fs.rename(temporary, target);
  }

  function publicState() {
    return {
      phase: state.phase,
      local: state.local,
      localCommit: state.localCommit,
      latest: state.latest,
      // 必须一起暴露：applyNow 拿 checkNow 的返回值当输入，少了它写出的
      // version.json 就没有 commit，「忘 bump 版本号」的兜底判据会失效。
      latestCommit: state.latestCommit,
      updateAvailable: state.updateAvailable,
      checkedAt: state.checkedAt,
      appliedVersion: state.appliedVersion,
      depsChanged: state.depsChanged,
      lastError: state.lastError,
      blockedBy: state.blockedBy ?? null,
      autoApply: state.autoApply,
      dryRun,
    };
  }

  /**
   * 启动成功后的收尾：删掉 pending 标记，说明新版本真的跑起来了。
   * 必须在"网关已监听 + 完成一轮探测"之后调用，不能更早 ——
   * 那时还没证明新代码可用。
   */
  async function noteStartup() {
    try {
      const text = await fs.readFile(pendingFile, 'utf8');
      const pending = JSON.parse(text);
      await fs.unlink(pendingFile).catch(() => {});
      state.appliedVersion = pending?.version ?? state.appliedVersion;
      setPhase('idle', { lastError: null });
      log(`update: 新版本 ${pending?.version ?? '?'} 已确认启动成功`);
    } catch {
      // 没有 pending = 正常启动，什么都不用做。
    }
  }

  /**
   * 启动失败时的自动回滚。
   *
   * 由 run.mjs 的启动异常处理器调用：新代码若在 listen 之前就抛错，说明这次更新
   * 是坏的 —— 把上一次的备份整体还原，然后退出，让 watchdog/systemd 重新拉起，
   * 用户看到的是"旧版本还在跑"，而不是"网关没了"。
   */
  async function recoverAfterStartupFailure() {
    const result = await rollbackPendingUpdate({ directory, codeDir });
    if (result.ok) log(`update: 新版本启动失败，已回滚到 ${result.rolledBackTo ?? '上一个版本'}`);
    return result;
  }

  /** 自动检查 + 空闲自动应用。由 run.mjs 在每轮循环里调用（不阻塞主循环）。 */
  async function tick() {
    if (!state.updateAvailable || !autoApply || busy) return;
    if (state.phase !== 'idle') return;
    // 发现新版后至少等一分钟再动手：给「刚开机就撞上更新」留出缓冲，
    // 也避免用户正打开 App 的瞬间被重启打断。
    if (!state.checkedAt || now() - Date.parse(state.checkedAt) < 60 * 1000) return;
    if (!isIdle()) return;
    const result = await applyNow({ reason: 'auto-idle' });
    if (result.ok && result.needsRestart && typeof restarter === 'function') {
      // 重启放在下一轮事件循环：让 HTTP 响应/日志先落地，再退出。
      setTimeout(() => restarter(), 300);
    }
  }

  function start() {
    // 先把本地版本填进状态（同步语义上的"立即可用"），再排检查定时器。
    void prime();
    if (checkIntervalMs <= 0) return;
    initialTimer = setTimeout(() => { void checkNow({ force: true }); }, initialDelayMs);
    initialTimer.unref?.();
    timer = setInterval(() => { void checkNow({ force: true }); }, checkIntervalMs);
    // unref：定时器不能拖住进程退出（网关生命周期由 run.mjs 的 while 循环管）。
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (initialTimer) clearTimeout(initialTimer);
    timer = null;
    initialTimer = null;
  }

  function claims(pathname) {
    return pathname === UPDATE_PREFIX || pathname.startsWith(`${UPDATE_PREFIX}/`);
  }

  /**
   * 控制面。与 /pal-control/restart 同一套约定：POST 触发、Cookie 鉴权、
   * 有结果立刻返回 JSON（不挂 SSE —— 更新没有"每一步都要推给手机"的必要，
   * 手机在乎的是"有没有装好"，那在 /pal-control/update/status 里）。
   */
  async function handle(req, res, pathname) {
    const send = (status, payload) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
    };

    const requireAuth = async () => {
      if (typeof authorize !== 'function') return true;
      if (!String(req.headers.cookie || '').trim()) return false;
      return authorize(req.headers.cookie);
    };

    try {
      if (pathname === `${UPDATE_PREFIX}/status` && req.method === 'GET') {
        // 状态只读也要鉴权：它暴露的是"电脑装了什么版本"，属于设备信息。
        if (!await requireAuth()) return send(401, { ok: false, error: 'auth-required' });
        return send(200, { ok: true, ...publicState() });
      }
      if (pathname === `${UPDATE_PREFIX}/check` && req.method === 'POST') {
        if (!await requireAuth()) return send(401, { ok: false, error: 'auth-required' });
        const result = await checkNow({ force: true });
        return send(result.ok ? 200 : 502, result);
      }
      if (pathname === `${UPDATE_PREFIX}/apply` && req.method === 'POST') {
        if (!await requireAuth()) return send(401, { ok: false, error: 'auth-required' });
        const result = await applyNow({ reason: 'remote-request' });
        if (result.ok && result.needsRestart && typeof restarter === 'function') {
          setTimeout(() => restarter(), 300);
        }
        return send(result.status ?? (result.ok ? 200 : 500), result);
      }
      return send(404, { ok: false, error: 'not-found' });
    } catch (error) {
      if (!res.headersSent) send(500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
      return undefined;
    }
  }

  /** 注入 /api/pair/status（App 打开就能看到"电脑端有没有新版"）。 */
  function snapshot() {
    return publicState();
  }

  return {
    start,
    stop,
    tick,
    prime,
    checkNow,
    applyNow,
    noteStartup,
    recoverAfterStartupFailure,
    claims,
    handle,
    snapshot,
    state,
    pendingFile,
    stateFile,
  };
}
