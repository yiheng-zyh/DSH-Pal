/**
 * 旧 WebView 兼容层：把 DSH 前端 JS 按需降级编译（语法级，不是 polyfill）。
 *
 * 背景（2026-12-07 用 LG V500N / Android 10 / WebView 79 实测）：
 *   DSH 主包 index-*.js 里 `?.` 出现 506 次、`??` 863 次、`||=` 26 次。
 *   这些是**解析期**语法，WebView 79（Chrome 80 才有可选链）会直接抛
 *   `Uncaught SyntaxError: Unexpected token '?'`，整个脚本一行都不执行 ——
 *   这种错误 polyfill 补不了（polyfill 只能补运行期 API）。
 *   实测 esbuild 以 target=chrome79 转译 1 MB 主包耗时约 200 ms、体积 +37%。
 *
 * 设计约束：
 *   - **只对旧内核生效**：UA 里 Chrome 主版本 < 80 才转，新设备拿原始字节（零影响）。
 *   - **失败绝不改坏**：esbuild 缺失、超时、转译抛错 → 原样透传，并在日志里说一次。
 *   - **缓存按内容哈希**：同一份资源只转一次；上限 24 条，避免内存无界增长。
 *   - **不碰压缩字节**：上游若仍回了 gzip，直接透传（宁可不转，也不产出坏 body）。
 */

import fsSync from 'node:fs';
import path from 'node:path';

const LEGACY_MAX_MAJOR = 79;          // Chrome <= 79 需要降级（80 起支持 ?. / ??）
const CACHE_MAX_ENTRIES = 24;
const MAX_TRANSFORM_BYTES = 12 * 1024 * 1024;

/** 需要转译的路径：前端资源与插件包，以及 Service Worker。 */
const ASSET_PATTERN = /^\/(?:assets|plugins)\/.+\.js$|^\/pair-app\.sw\.js$/;
/** 插件包的实际 URL 形如 /plugins/??a/client.js,b/client.js —— 不以下载 .js 结尾也要转。 */
const PLUGIN_PATTERN = /^\/plugins\//;

let esbuild = null;
let esbuildState = 'unknown'; // unknown | ready | missing
let warned = false;
/** 最近一次转译失败原因（诊断用，成功后清空）。 */
let lastError = '';
export function lastDownlevelError(){return lastError;}
const cache = new Map();       // key -> {code, savedAt}

/** 从 UA 里取 Chrome 主版本；取不到返回 0（视为未知，不做转译）。 */
export function chromeMajor(req) {
  const ua = String(req?.headers?.['user-agent'] || '');
  const match = /Chrome\/(\d+)/.exec(ua);
  return match ? Number(match[1]) : 0;
}

/**
 * 这个请求是不是来自需要降级的老内核。
 *
 * 另有一个**调试用强制开关**：数据目录里存在 `force-legacy` 文件时，所有请求都按老内核处理。
 * 这样能在新引擎上验证「降级后的代码能否正常跑」—— 只改 UA 做不到：UA 只影响网关的判断，
 * 改不了浏览器本身支持哪些语法与 API。
 */
export function legacyClient(req) {
  if (forceLegacy()) return true;
  const major = chromeMajor(req);
  return major > 0 && major <= LEGACY_MAX_MAJOR;
}

/** <数据目录>/force-legacy 存在即强制降级（调试用，删掉文件即恢复）。 */
export function forceLegacy() {
  try {
    const base = process.env.LOCALAPPDATA;
    if (!base) return false;
    return fsSync.existsSync(path.join(base, 'DSHPal', 'remote-access', 'force-legacy'));
  } catch {
    return false;
  }
}

export function isAssetPath(pathname) {
  const path = String(pathname || '');
  return ASSET_PATTERN.test(path) || PLUGIN_PATTERN.test(path);
}

/** 需要处理内联脚本的 HTML 文档（页面的 boot 脚本是内联的，转译资源覆盖不到）。 */
export function isHtmlPath(pathname) {
  const path = String(pathname || '');
  return path === '/' || /\.html$/.test(path) || path.startsWith('/pair-app') || path.startsWith('/pair-accept');
}

/** 前端可以显式要求降级（例如自己在老内核上做自检时）。 */
export function forcedLegacy(req) {
  try {
    const url = new URL(req?.url || '', 'http://127.0.0.1');
    return url.searchParams.get('pal_legacy') === '1';
  } catch {
    return false;
  }
}

async function loadEsbuild() {
  if (esbuildState === 'ready') return esbuild;
  if (esbuildState === 'missing') return null;
  try {
    esbuild = await import('esbuild');
    esbuildState = 'ready';
    return esbuild;
  } catch {
    esbuildState = 'missing';
    return null;
  }
}

/**
 * 把一段 JS 降到 Chrome 79 能解析的语法。
 * @returns {Promise<string|null>} 转译结果；null 表示「保持原样」
 */
export async function downlevel(source, { target = `chrome${LEGACY_MAX_MAJOR}` } = {}) {
  if (typeof source !== 'string' || !source) return null;
  if (source.length > MAX_TRANSFORM_BYTES) return null;
  const build = await loadEsbuild();
  if (!build) return null;
  const key = `${target}:${source.length}:${hash(source)}`;
  const hit = cache.get(key);
  if (hit) return hit.code;
  try {
    const result = build.transformSync(source, {
      target,
      loader: 'js',
      format: 'esm',
      legalComments: 'none',
      charset: 'utf8',
    });
    if (!result?.code) return null;
    cache.set(key, { code: result.code, savedAt: Date.now() });
    while (cache.size > CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    return result.code;
  } catch (error) {
    lastError = String(error?.message || error).slice(0, 200);
    if (!warned) {
      warned = true;
      // 只提醒一次：同一种失败会在每次加载时重复出现，刷屏没有意义。
      console.warn(`legacy-web: 转译失败，改为原样透传（${String(error?.message || error).slice(0, 160)}）`);
    }
    return null;
  }
}

/** 简单的内容哈希（只用于缓存键，不需要抗碰撞强度）。 */
function hash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = (h1 ^ code) * 0x01000193 >>> 0;
    if (i % 3 === 0) h2 = (h2 ^ code) * 0x01000193 >>> 0;
  }
  return `${h1.toString(16)}${h2.toString(16)}`;
}

/**
 * 把 HTML 里的**内联脚本**降级。
 *
 * 为什么需要：真机上 `pair-app:50` / `pair-app:639` 两处内联 boot 脚本也用了 `?.`，
 * 只转译外部资源页面依旧白屏。做法是只挑没有 `src=` 的 `<script>`，跳过
 * `type="application/json"` 之类的非脚本块，逐段降级后原样拼回。
 * 任何一段失败就保留原文（宁可少转一段，也不产出坏文档）。
 */
export async function downlevelHtml(html, options = {}) {
  const source = String(html || '');
  if (!source || source.length > 4 * 1024 * 1024) return null;
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const jobs = [];
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const attrs = match[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /type\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase() || '';
    if (type && !/javascript|module|^$/.test(type)) continue;   // JSON-LD / 模板块不动
    if (!match[2].trim()) continue;
    jobs.push({ raw: match[0], body: match[2] });
  }
  if (!jobs.length) return null;
  const converted = await Promise.all(jobs.map(async job => {
    const code = await downlevel(job.body, options);
    return code ? job.raw.replace(job.body, () => code) : null;
  }));
  if (converted.every(item => item === null)) return null;
  let out = source;
  jobs.forEach((job, index) => {
    const replacement = converted[index];
    if (replacement) out = out.replace(job.raw, () => replacement);
  });
  return out;
}

/** 诊断用：当前兼容层状态（写进 /pal-control 或日志时用）。 */
export function legacyState() {
  return {esbuild: esbuildState, cached: cache.size, maxMajor: LEGACY_MAX_MAJOR};
}
