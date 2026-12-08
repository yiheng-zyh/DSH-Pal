/**
 * 更新检查的单元测试。
 *
 * 重点钉住三件事（都是"错了也看不出来"的那种）：
 *   1. 版本号带前缀（`tool-0.1.10`）必须比 `0.1.9` 新 —— 按 `-` 切分会静默判反；
 *   2. 清单里的文件名不许带路径分隔符 —— 否则一次更新就能写到目录外；
 *   3. 版本号相同但 commit 不同，必须判为"有更新" —— 这是忘记 bump 版本号时唯一的兜底。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  TOOL_ID,
  compareVersions,
  hasUpdate,
  parseManifest,
  checkForUpdate,
} from './update-check.mjs';

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function fakeResponse({ ok = true, status = 200, json, bytes } = {}) {
  return {
    ok,
    status,
    async json() { return json; },
    async arrayBuffer() { return bytes ?? new ArrayBuffer(0); },
  };
}

function manifest(overrides = {}) {
  return {
    tool: TOOL_ID,
    version: '0.2.0',
    commit: 'abc1234',
    builtAt: '2026-12-08T00:00:00.000Z',
    files: { 'gateway.mjs': sha('gateway'), 'run.mjs': sha('run') },
    ...overrides,
  };
}

test('compareVersions 处理前缀与预发布', () => {
  assert.ok(compareVersions('0.1.10', '0.1.9') > 0);
  assert.ok(compareVersions('tool-0.1.10', 'tool-0.1.9') > 0);
  assert.ok(compareVersions('0.1.0', '0.1.0-alpha.2') > 0);
  assert.ok(compareVersions('v1.2.3', '1.2.3') === 0);
  assert.ok(compareVersions('0.1.9', '0.1.10') < 0);
});

test('hasUpdate：版本更高、或同版本但 commit 不同', () => {
  assert.equal(hasUpdate({ version: '0.2.0', commit: 'b' }, { version: '0.1.0', commit: 'a' }), true);
  assert.equal(hasUpdate({ version: '0.1.0', commit: 'b' }, { version: '0.1.0', commit: 'a' }), true);
  assert.equal(hasUpdate({ version: '0.1.0', commit: 'a' }, { version: '0.1.0', commit: 'a' }), false);
  // 本地完全没有版本信息：当成"需要更新"，否则新装机会永远收不到更新。
  assert.equal(hasUpdate({ version: '0.1.0', commit: 'a' }, null), true);
});

test('parseManifest 拒绝路径穿越与坏哈希', () => {
  assert.equal(parseManifest(manifest({ files: { '../evil.mjs': sha('x') } })), null);
  assert.equal(parseManifest(manifest({ files: { 'a/b.mjs': sha('x') } })), null);
  assert.equal(parseManifest(manifest({ files: { 'gateway.mjs': 'not-a-hash' } })), null);
  assert.equal(parseManifest(manifest({ tool: 'other-tool' })), null);
  assert.equal(parseManifest(manifest({ version: 'nope' })), null);
  assert.equal(parseManifest(manifest({ files: {} })), null);
  assert.ok(parseManifest(manifest()));
});

test('checkForUpdate 三源并发：坏的源被忽略，最快的源胜出', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('jsdelivr')) throw Error('timeout');
    if (url.includes('gh-proxy')) return fakeResponse({ ok: false, status: 502 });
    return fakeResponse({ json: manifest() });
  };
  const result = await checkForUpdate({
    fetchImpl,
    local: { version: '0.1.0', commit: 'old' },
    mirrors: [
      { id: 'raw', base: 'https://raw.example/tools/remote-access' },
      { id: 'gh-proxy', base: 'https://proxy.example/tools/remote-access' },
      { id: 'jsdelivr', base: 'https://cdn.example/tools/remote-access' },
    ],
    timeoutMs: 2000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.latest, '0.2.0');
  assert.equal(result.updateAvailable, true);
  assert.equal(result.source, 'raw');
  assert.equal(result.base, 'https://raw.example/tools/remote-access');
  assert.ok(calls.length >= 3);
});

test('checkForUpdate 所有源都失败时如实报错，不把旧数据当结论', async () => {
  const result = await checkForUpdate({
    fetchImpl: async () => { throw Error('network down'); },
    local: { version: '0.1.0', commit: 'old' },
    mirrors: [{ id: 'only', base: 'https://x.example/t' }],
    timeoutMs: 500,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /network down/);
  assert.equal(result.latest, undefined);
});
