/**
 * 自更新编排层的端到端测试（临时目录 + 假镜像）。
 *
 * 钉住的是"用户实际会遇到的结果"：
 *   - 检查到新版 → 应用后磁盘上的文件真的变了、版本清单也跟着变；
 *   - 应用后留下 pending 标记，启动成功才清掉（这是自动回滚的唯一凭据）；
 *   - 开发机（git 工作区）默认拒绝自动替换，不许弄脏未提交的代码。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createUpdateService } from './update-service.mjs';
import { TOOL_ID } from './update-check.mjs';

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

const NEW_GATEWAY = 'export const version = "2";\n';
const NEW_RUN = 'console.log("run v2");\n';

function fakeResponse({ ok = true, status = 200, json, body } = {}) {
  return {
    ok,
    status,
    async json() { return json; },
    async arrayBuffer() {
      return new TextEncoder().encode(body ?? '').buffer;
    },
  };
}

/** 一个假镜像：清单 + 文件都从这个函数返回。 */
function mirror({ version = '0.2.0', commit = 'newcommit', files = null } = {}) {
  const table = files ?? {
    'gateway.mjs': NEW_GATEWAY,
    'run.mjs': NEW_RUN,
  };
  const manifest = {
    tool: TOOL_ID,
    version,
    commit,
    builtAt: '2026-12-08T00:00:00.000Z',
    files: Object.fromEntries(Object.entries(table).map(([name, text]) => [name, sha(text)])),
  };
  return async (url) => {
    if (url.endsWith('/version.json')) return fakeResponse({ json: manifest });
    const name = url.split('/').pop();
    if (name in table) return fakeResponse({ body: table[name] });
    return fakeResponse({ ok: false, status: 404 });
  };
}

async function fixture() {
  const codeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pal-code-'));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pal-data-'));
  await fs.writeFile(path.join(codeDir, 'package.json'), JSON.stringify({ name: 'dsh-pal-remote-access', version: '0.1.0' }));
  await fs.writeFile(path.join(codeDir, 'version.json'), JSON.stringify({
    tool: TOOL_ID,
    version: '0.1.0',
    commit: 'oldcommit',
    // files 不能为空：空清单会被 parseManifest 整份判为非法（防"半截清单"覆盖用户文件），
    // 那样 localCommit 就读不到，测试也就测不到真实路径。
    files: { 'gateway.mjs': sha('old gateway') },
  }));
  await fs.writeFile(path.join(codeDir, 'gateway.mjs'), 'export const version = "1";\n');
  await fs.writeFile(path.join(codeDir, 'run.mjs'), 'console.log("run v1");\n');
  return { codeDir, directory };
}

test('检查 → 应用 → 文件与清单都更新 → 启动确认后清掉 pending', async () => {
  const { codeDir, directory } = await fixture();
  const service = createUpdateService({
    directory,
    codeDir,
    fetchImpl: mirror(),
    checkIntervalMs: 0,
    allowGitRepo: true, // 临时目录不是 git 仓，但显式声明意图
  });

  const check = await service.checkNow({ force: true });
  assert.equal(check.ok, true);
  assert.equal(check.updateAvailable, true);
  assert.equal(check.latest, '0.2.0');

  const applied = await service.applyNow({ reason: 'test' });
  assert.equal(applied.ok, true);
  assert.equal(applied.code, 'applied');
  assert.equal(applied.needsRestart, true);

  // 代码真的换了
  assert.equal(await fs.readFile(path.join(codeDir, 'gateway.mjs'), 'utf8'), NEW_GATEWAY);
  assert.equal(await fs.readFile(path.join(codeDir, 'run.mjs'), 'utf8'), NEW_RUN);

  // 清单跟着更新（否则下次检查会一直认为"有新版本"→ 无限循环更新）
  const manifest = JSON.parse(await fs.readFile(path.join(codeDir, 'version.json'), 'utf8'));
  assert.equal(manifest.version, '0.2.0');
  assert.equal(manifest.commit, 'newcommit');

  // pending 是自动回滚的唯一凭据
  const pending = JSON.parse(await fs.readFile(service.pendingFile, 'utf8'));
  assert.equal(pending.version, '0.2.0');
  await fs.access(pending.backupDir);

  // 启动成功后 pending 被清掉
  await service.noteStartup();
  await assert.rejects(fs.access(service.pendingFile));
});

test('没有新版时 applyNow 直接返回 already-latest，不动任何文件', async () => {
  const { codeDir, directory } = await fixture();
  const service = createUpdateService({
    directory,
    codeDir,
    fetchImpl: mirror({ version: '0.1.0', commit: 'oldcommit' }),
    checkIntervalMs: 0,
    allowGitRepo: true,
  });
  const applied = await service.applyNow({ reason: 'test' });
  assert.equal(applied.ok, true);
  assert.equal(applied.code, 'already-latest');
  assert.equal(await fs.readFile(path.join(codeDir, 'gateway.mjs'), 'utf8'), 'export const version = "1";\n');
});

test('git 工作区默认拒绝自动替换（开发机保护）', async () => {
  const { codeDir, directory } = await fixture();
  await fs.mkdir(path.join(codeDir, '.git'));
  const service = createUpdateService({
    directory,
    codeDir,
    fetchImpl: mirror(),
    checkIntervalMs: 0,
    // 不传 allowGitRepo：走默认保护
  });
  const applied = await service.applyNow({ reason: 'test' });
  assert.equal(applied.ok, false);
  assert.equal(applied.status, 409);
  assert.equal(applied.error, 'git-worktree');
  // 文件必须原样
  assert.equal(await fs.readFile(path.join(codeDir, 'gateway.mjs'), 'utf8'), 'export const version = "1";\n');
});

test('下载中断网时失败但不破坏目录（回滚路径在替换前）', async () => {
  const { codeDir, directory } = await fixture();
  const good = mirror();
  const fetchImpl = async (url) => {
    if (url.endsWith('/version.json')) return good(url);
    throw Error('connection reset');
  };
  const service = createUpdateService({
    directory,
    codeDir,
    fetchImpl,
    checkIntervalMs: 0,
    allowGitRepo: true,
  });
  const applied = await service.applyNow({ reason: 'test' });
  assert.equal(applied.ok, false);
  assert.match(applied.error, /下载失败/);
  assert.equal(await fs.readFile(path.join(codeDir, 'gateway.mjs'), 'utf8'), 'export const version = "1";\n');
});

test('tick 只在有新版且空闲时动手', async () => {
  const { codeDir, directory } = await fixture();
  const applied = [];
  const service = createUpdateService({
    directory,
    codeDir,
    fetchImpl: mirror(),
    checkIntervalMs: 0,
    allowGitRepo: true,
    autoApply: true,
    isIdle: () => true,
    restarter: () => applied.push('restart'),
  });
  // 先检查（tick 要求 checkedAt 至少已过去一分钟，这里直接伪造时间点）
  await service.checkNow({ force: true });
  await service.tick(); // 刚检查完 < 60s，不应该动手
  assert.equal(service.state.phase, 'idle');
  service.state.checkedAt = new Date(Date.now() - 120_000).toISOString();
  await service.tick();
  assert.equal(service.state.phase, 'restarting');
});

test('prime 不联网就填好本地版本（避免刚重启的网关被误报过低）', async () => {
  const { codeDir, directory } = await fixture();
  const service = createUpdateService({ directory, codeDir, checkIntervalMs: 0, allowGitRepo: true });
  // 未联网、未检查
  assert.equal(service.state.local, null);
  await service.prime();
  assert.equal(service.state.local, '0.1.0');
  assert.equal(service.state.localCommit, 'oldcommit');
  // 关键：known 由网关侧派生，local 有值就不会被判"版本未知 = 过低"
  assert.equal(service.snapshot().local, '0.1.0');
});
