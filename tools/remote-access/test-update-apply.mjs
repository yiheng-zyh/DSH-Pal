/**
 * 更新执行器的单元测试（下载/校验/替换/回滚）。
 *
 * 这里要证明的是"最坏情况下用户不会坏得更惨"：
 *   - 哈希不符 → 一个文件都不动；
 *   - 替换中途失败 → 已替换的按逆序回滚回原内容；
 *   - 备份可用 → 能整体回退到上一版。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  applyFiles,
  downloadToStaging,
  hashFiles,
  planUpdate,
  rollbackFromDirectory,
  verifyStaging,
} from './update-apply.mjs';

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

async function tempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), `pal-${prefix}-`));
}

test('planUpdate：只下载哈希不同的文件', () => {
  const manifest = { files: { 'a.mjs': sha('A'), 'b.mjs': sha('B') } };
  const plan = planUpdate({ manifest, localHashes: { 'a.mjs': sha('A'), 'b.mjs': sha('old') } });
  assert.deepEqual(plan.skip, ['a.mjs']);
  assert.deepEqual(plan.download.map((item) => item.name), ['b.mjs']);
});

test('hashFiles：读不到的文件不出现在结果里（视为需要下载）', async () => {
  const dir = await tempDir('hash');
  await fs.writeFile(path.join(dir, 'a.mjs'), 'A');
  const hashes = await hashFiles(dir, ['a.mjs', 'missing.mjs']);
  assert.equal(hashes['a.mjs'], sha('A'));
  assert.equal(Object.hasOwn(hashes, 'missing.mjs'), false);
});

test('downloadToStaging：哈希不符时失败且不写文件', async () => {
  const staging = await tempDir('stage');
  const result = await downloadToStaging({
    base: 'https://mirror.example/t',
    download: [{ name: 'gateway.mjs', hash: sha('expected') }],
    stagingDir: staging,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async arrayBuffer() { return new TextEncoder().encode('tampered').buffer; },
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /sha256/);
  await assert.rejects(fs.access(path.join(staging, 'gateway.mjs')));
});

test('downloadToStaging + verifyStaging：正常下载并通过二次校验', async () => {
  const staging = await tempDir('stage2');
  const body = 'export const x = 1;\n';
  const result = await downloadToStaging({
    base: 'https://mirror.example/t',
    download: [{ name: 'gateway.mjs', hash: sha(body) }],
    stagingDir: staging,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async arrayBuffer() { return new TextEncoder().encode(body).buffer; },
    }),
  });
  assert.equal(result.ok, true);
  const verified = await verifyStaging({ stagingDir: staging, download: [{ name: 'gateway.mjs', hash: sha(body) }] });
  assert.equal(verified.ok, true);
});

test('applyFiles：备份原文件后才替换（新增文件也能正确落地）', async () => {
  const target = await tempDir('target');
  const staging = await tempDir('stage3');
  const backup = await tempDir('backup');
  await fs.writeFile(path.join(target, 'old.mjs'), 'OLD');
  await fs.writeFile(path.join(staging, 'old.mjs'), 'NEW');
  await fs.writeFile(path.join(staging, 'added.mjs'), 'ADDED');

  const result = await applyFiles({
    stagingDir: staging,
    targetDir: target,
    backupDir: backup,
    download: [{ name: 'old.mjs', hash: sha('NEW') }, { name: 'added.mjs', hash: sha('ADDED') }],
  });
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(path.join(target, 'old.mjs'), 'utf8'), 'NEW');
  assert.equal(await fs.readFile(path.join(target, 'added.mjs'), 'utf8'), 'ADDED');
  assert.equal(await fs.readFile(path.join(backup, 'old.mjs'), 'utf8'), 'OLD');
});

test('applyFiles：中途失败会按逆序回滚，目录回到原样', async () => {
  const target = await tempDir('target2');
  const staging = await tempDir('stage4');
  const backup = await tempDir('backup2');
  await fs.writeFile(path.join(target, 'a.mjs'), 'A-OLD');
  await fs.writeFile(path.join(target, 'b.mjs'), 'B-OLD');
  await fs.writeFile(path.join(staging, 'a.mjs'), 'A-NEW');
  // b.mjs 故意不放到 staging：第二次 copyFile 会失败，用来触发回滚。
  const result = await applyFiles({
    stagingDir: staging,
    targetDir: target,
    backupDir: backup,
    download: [{ name: 'a.mjs', hash: sha('A-NEW') }, { name: 'b.mjs', hash: sha('B-NEW') }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(await fs.readFile(path.join(target, 'a.mjs'), 'utf8'), 'A-OLD');
  assert.equal(await fs.readFile(path.join(target, 'b.mjs'), 'utf8'), 'B-OLD');
});

test('rollbackFromDirectory：整体回到备份内容', async () => {
  const target = await tempDir('target3');
  const backup = await tempDir('backup3');
  await fs.writeFile(path.join(target, 'gateway.mjs'), 'BROKEN');
  await fs.writeFile(path.join(backup, 'gateway.mjs'), 'GOOD');
  const result = await rollbackFromDirectory({ backupDir: backup, targetDir: target });
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(path.join(target, 'gateway.mjs'), 'utf8'), 'GOOD');
});
