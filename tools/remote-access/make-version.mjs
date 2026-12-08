/**
 * 生成 `version.json` —— 网关自更新的「版本真相源」。
 *
 * 什么时候跑：**每次发布前**（改完代码、push 之前）在工具目录执行
 *   node make-version.mjs
 * 忘了跑会怎样：远端清单还是旧的 → 用户收不到这次更新，但**不会坏任何东西**
 * （清单里每个文件的 sha256 才是替换依据，清单旧就意味着"不换"）。
 *
 * 为什么清单里要带每个文件的 sha256 而不是只写版本号：
 *   1. 版本号是给人看的，哈希才是"到底换哪几个文件"的依据 —— 只改了一个 .mjs
 *      就只下载那一个，用户不必每次重下整个工具；
 *   2. 下载后逐个校验，传输截断/镜像返回旧版/中间被篡改都会当场失败，
 *      而不是把坏文件写进正在跑的目录。
 *
 * 为什么 commit 也要进清单：有人（包括我自己）会忘记 bump 版本号。
 * 版本号相同时用 commit 差异兜底，否则那次更新对所有用户永久不可见、且无任何报错。
 *
 * 用法：
 *   node make-version.mjs          # 按 package.json 的 version 生成
 *   node make-version.mjs --bump   # 先把 patch 位 +1 写回 package.json，再生成
 *
 * @module remote-access/make-version
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

/** 允许进清单的文件：运行需要的东西。 */
const INCLUDE = [/\.mjs$/i, /\.ps1$/i, /\.vbs$/i, /\.cs$/i, /\.cmd$/i, /^package\.json$/i];
/** 明确排除：测试/校验脚本（用户不需要）、生成物、文档、日志。 */
const EXCLUDE = [/^test-.*\.mjs$/i, /^verify-.*\.mjs$/i, /^make-version\.mjs$/i, /^version\.json$/i, /^package-lock\.json$/i, /\.md$/i, /\.log$/i];

function included(name) {
  if (EXCLUDE.some((pattern) => pattern.test(name))) return false;
  return INCLUDE.some((pattern) => pattern.test(name));
}

async function sha256(file) {
  const bytes = await fs.readFile(file);
  return createHash('sha256').update(bytes).digest('hex');
}

async function gitCommit() {
  try {
    const { stdout } = await execute('git', ['-C', here, 'rev-parse', '--short', 'HEAD'], { timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    // 不是 git 装法（用户从 zip 解压）：没有 commit，清单里留 null。
    return null;
  }
}

async function main() {
  const bump = process.argv.includes('--bump');
  const packageFile = path.join(here, 'package.json');
  const pkg = JSON.parse(await fs.readFile(packageFile, 'utf8'));

  if (!/^\d+\.\d+\.\d+/.test(String(pkg.version ?? ''))) {
    throw Error(`package.json 里的 version 不合法：${pkg.version}`);
  }

  if (bump) {
    const [major, minor, patch] = String(pkg.version).split('.').map((part) => Number.parseInt(part, 10));
    pkg.version = `${major}.${minor}.${patch + 1}`;
    await fs.writeFile(packageFile, `${JSON.stringify(pkg, null, 2)}\n`);
    console.log(`make-version: 版本号 +1 → ${pkg.version}`);
  }

  const names = (await fs.readdir(here)).filter((name) => included(name)).sort();
  const files = {};
  for (const name of names) files[name] = await sha256(path.join(here, name));

  const manifest = {
    tool: 'dsh-pal-remote-access',
    version: pkg.version,
    commit: await gitCommit(),
    builtAt: new Date().toISOString(),
    files,
  };
  await fs.writeFile(path.join(here, 'version.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`make-version: version.json 已生成（${names.length} 个文件，version=${manifest.version}，commit=${manifest.commit ?? '无'}）`);
  // 打印清单本身，便于发布前肉眼核对"这次到底会发哪些文件"。
  for (const name of names) console.log(`  ${name}`);
}

await main();
